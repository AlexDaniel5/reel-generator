import type { Transcript, TranscriptSegment, TranscriptWord } from "@/types";
import { tokenKind, tokenize } from "@/lib/transcription/tokens";

/**
 * Deterministic narrative-analysis engine shared by every clip-selection
 * provider. It turns a word-timed transcript into *sentences* (using punctuation
 * and speech pauses), then scores candidate start/end points so a clip can be
 * cut on a natural boundary rather than a fixed duration.
 *
 * The central idea: the moment that is *most interesting* (the "peak") and the
 * moment the viewer feels *satisfied enough to stop* (the "resolution") are
 * usually DIFFERENT timestamps. `refineBoundaries` keeps the peak inside the clip
 * and picks the start/end pair that enters cleanly, resolves near where the
 * provider said the idea ends, and stays within the duration limits. Everything here is pure and cheap — no model calls — so it both
 * powers the offline mock provider and tightens the LLM provider's rough spans.
 */

// --- lexical signals --------------------------------------------------------

/** Words that, when present, hint a segment is a strong short-form moment. */
export const HOOK_WORDS = [
  "mistake", "secret", "never", "always", "most", "biggest", "how", "why",
  "stop", "truth", "data", "wish", "surprised", "shocked", "impossible",
  "breakthrough", "doubled", "tripled", "framework", "lesson", "changed",
  "counterintuitive", "nobody", "everyone", "actually", "realized", "worst",
  "best", "crazy", "insane", "literally",
];

/** Phrases that signal a thought is *concluding* — ideal places to end. */
const CONCLUSION_CUES = [
  "and that's", "that's why", "that's how", "that's the", "the point is",
  "the lesson", "bottom line", "in the end", "at the end of the day",
  "turns out", "turned out", "i realized", "we realized", "which is why",
  "so that's", "and so", "the takeaway", "long story short", "the moral",
  "ultimately", "in short", "that's what", "and that is", "finally",
];

/** Phrases at the START of the NEXT sentence that mark a topic change — i.e. the
 *  current sentence is a clean place to stop. */
const TOPIC_SHIFT_CUES = [
  "so anyway", "anyway", "okay so", "ok so", "alright so", "now", "let's",
  "lets", "moving on", "another thing", "but yeah", "so yeah", "next",
  "on the other", "speaking of", "by the way", "switching",
];

/** Words a sentence should not END on — leaves the thought dangling. */
const DANGLING_TAIL = new Set([
  "and", "but", "so", "because", "or", "the", "a", "an", "to", "that", "with",
  "of", "for", "in", "on", "at", "is", "was", "were", "are", "like", "um",
  "uh", "if", "when", "while", "as", "by", "from", "into", "about", "my",
  "your", "his", "her", "their", "our", "its",
]);

/** Words a sentence should not START on — they reference missing context,
 *  which means the clip is starting too late / mid-thought. */
const ANAPHORA_HEAD = new Set([
  "and", "but", "so", "because", "or", "then", "also", "which", "it", "this",
  "that", "these", "those", "they", "them", "he", "she", "him", "her", "his",
  "its", "their", "anyway", "plus", "however", "therefore", "thus",
]);

// --- tuning constants -------------------------------------------------------

const SENTENCE_PAUSE = 0.65; // gap (s) that forces a sentence break absent punctuation
const FRESH_START_PAUSE = 0.5; // gap (s) before a sentence that marks a clean entry
const MAX_SENTENCE_WORDS = 42; // runaway unpunctuated speech is split past this…
const MAX_SENTENCE_SECONDS = 14; // …or past this, whichever comes first
const START_PAD = 0.12; // lead-in padding (s) so the first word isn't clipped
const END_PAD = 0.18; // tail padding (s) so the final word isn't clipped
const MAX_END_PAD = 0.5; // longer tail when silence follows, so the ending can land
const MAX_REACTION = 2.5; // how much of a laugh or applause to keep after a line (s)

// How strongly a provider's stated resolution pulls the end of the clip. Model
// timestamps come from ~12-word transcript lines, so a small miss costs nothing.
const RESOLUTION_SLACK = 1.5; // s
const EARLY_END_COST = 8; // per second short of it: the payoff is being cut off
const LATE_END_COST = 5; // per second past it: trailing content
const START_SHIFT_COST = 1.5; // per sentence moved away from the stated start

// --- sentence model ---------------------------------------------------------

export interface Sentence {
  index: number;
  text: string;
  start: number;
  end: number;
  words: TranscriptWord[];
  gapBefore: number; // silence (s) before this sentence
  gapAfter: number; // silence (s) after this sentence
  endsTerminal: boolean; // ends with . ! ?
  /** End of the laughter/applause that directly follows, if any. */
  reactionEnd?: number;
}

const TERMINAL_RE = /[.!?]["')\]]?$/;

function wordsOf(segment: TranscriptSegment): TranscriptWord[] {
  if (segment.words && segment.words.length > 0) return segment.words;
  // Synthesize evenly-spaced words when a segment lacks timings.
  const tokens = tokenize(segment.text);
  if (tokens.length === 0) return [];
  const per = Math.max(0.2, segment.end - segment.start) / tokens.length;
  return tokens.map((t, i) => ({
    text: t,
    start: +(segment.start + i * per).toFixed(3),
    end: +(segment.start + (i + 1) * per).toFixed(3),
  }));
}

/** Flatten a transcript into one ordered word stream. */
function flattenWords(transcript: Transcript): TranscriptWord[] {
  return transcript.segments
    .flatMap(wordsOf)
    .filter((w) => w.text.trim())
    .sort((a, b) => a.start - b.start);
}

/**
 * Split a run that has no usable sentence end (typical of auto-captions) at its
 * most natural point: the longest pause, preferring commas and conjunctions,
 * and never right at the edge, which would leave a fragment.
 */
function splitRun(words: TranscriptWord[]): TranscriptWord[][] {
  const seconds = words[words.length - 1]!.end - words[0]!.start;
  if (words.length < 4) return [words];
  if (words.length <= MAX_SENTENCE_WORDS && seconds <= MAX_SENTENCE_SECONDS) return [words];

  const margin = Math.max(1, Math.floor(words.length * 0.2));
  let at = Math.floor(words.length / 2);
  let best = -Infinity;
  for (let i = margin; i <= words.length - margin; i++) {
    const prev = words[i - 1]!;
    const next = words[i]!;
    const score =
      next.start - prev.end +
      (/[,;:\u2014-]$/.test(prev.text) ? 0.3 : 0) +
      (/^(and|but|so|because|then|now|when|which)$/i.test(next.text) ? 0.15 : 0) -
      (DANGLING_TAIL.has(firstWord(prev.text)) ? 0.3 : 0) -
      Math.abs(i - words.length / 2) / words.length / 10; // tie-break to the middle
    if (score > best) {
      best = score;
      at = i;
    }
  }
  return [...splitRun(words.slice(0, at)), ...splitRun(words.slice(at))];
}

/**
 * Group a transcript's words into sentences: at terminal punctuation, at a
 * pause longer than SENTENCE_PAUSE, or where the speaker changes. Runs with
 * none of those are split at their best internal pause.
 */
export function buildSentences(transcript: Transcript): Sentence[] {
  const groups: TranscriptWord[][] = [];
  const reactions: { start: number; end: number }[] = [];
  let cur: TranscriptWord[] = [];
  const flush = () => {
    if (cur.length > 0) groups.push(...splitRun(cur));
    cur = [];
  };
  for (const w of flattenWords(transcript)) {
    const kind = tokenKind(w.text);
    if (kind !== "speech") {
      if (kind === "reaction") reactions.push({ start: w.start, end: w.end });
      flush(); // speaker change, laughter, music: the thought is over
      continue;
    }
    const prev = cur[cur.length - 1];
    if (prev && w.start - prev.end > SENTENCE_PAUSE) flush();
    cur.push(w);
    if (TERMINAL_RE.test(w.text)) flush();
  }
  flush();

  return groups.map((g, index) => {
    const start = g[0]!.start;
    const end = g[g.length - 1]!.end;
    const prev = groups[index - 1];
    const next = groups[index + 1];
    const nextStart = next ? next[0]!.start : Infinity;
    return {
      index,
      text: g.map((w) => w.text).join(" ").replace(/\s+/g, " ").trim(),
      start,
      end,
      words: g,
      gapBefore: prev ? Math.max(0, start - prev[prev.length - 1]!.end) : Infinity,
      gapAfter: Math.max(0, nextStart - end),
      endsTerminal: TERMINAL_RE.test(g[g.length - 1]!.text),
      reactionEnd: reactions.find((r) => r.start >= end - 0.1 && r.start < Math.min(end + 1, nextStart))
        ?.end,
    };
  });
}

// --- scoring helpers --------------------------------------------------------

/** Match any of the phrases as whole words, so "know" is not "now". */
function phraseMatcher(phrases: string[], where: "anywhere" | "start" = "anywhere"): RegExp {
  const body = phrases.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`${where === "start" ? "^\\W*" : "\\b"}(?:${body})\\b`, "i");
}

const HOOK_RE = phraseMatcher(HOOK_WORDS);
const HOOK_RES = HOOK_WORDS.map((w) => phraseMatcher([w]));
const CONCLUSION_RE = phraseMatcher(CONCLUSION_CUES);
const TOPIC_SHIFT_RE = phraseMatcher(TOPIC_SHIFT_CUES, "start");

function firstWord(text: string): string {
  return (text.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z']/g, "");
}

function lastWord(text: string): string {
  const toks = text.trim().split(/\s+/);
  return (toks[toks.length - 1] ?? "").toLowerCase().replace(/[^a-z']/g, "");
}

/**
 * How satisfying it is to END a clip on this sentence. This is the explicit
 * "ending quality" concept: it rewards finished sentences, conclusions,
 * emotional/narrative resolution and natural pauses, and penalizes dangling or
 * mid-thought stops. Range roughly [-40, 80].
 */
export function endingScore(sentences: Sentence[], idx: number): number {
  const s = sentences[idx];
  if (!s) return -Infinity;
  const concludes = CONCLUSION_RE.test(s.text);
  let score = 0;

  // sentence_completion
  if (s.endsTerminal) score += 25;
  else score += Math.min(14, Math.max(0, s.gapAfter) * 16);

  // conclusion_strength / thought_completion
  if (concludes) score += 22;

  // pause / natural_break
  score += Math.min(16, Math.max(0, s.gapAfter) * 18);

  // topic_transition — next sentence starts a new subject
  const next = sentences[idx + 1];
  if (next && TOPIC_SHIFT_RE.test(next.text)) score += 10;

  // emotional_resolution (approximated): a concluded thought that lands cleanly
  if (s.endsTerminal && concludes) score += 8;

  // the audience reacted: that is the payoff
  if (s.reactionEnd !== undefined) score += 14;

  // a trailing question is usually a hook, not a resolution
  if (/\?["')\]]?$/.test(s.text)) score -= 8;

  // penalties
  if (DANGLING_TAIL.has(lastWord(s.text))) score -= 32; // unfinished_sentence_penalty
  if (!s.endsTerminal && s.gapAfter < 0.25) score -= 16; // cut mid-sentence
  if (s.words.length < 3) score -= 8; // ending on a fragment / filler

  return score;
}

/**
 * How clean it is to START a clip on this sentence — rewards a fresh entry and
 * hooks, penalizes starting mid-sentence or on a word that needs prior context.
 */
export function startScore(sentences: Sentence[], idx: number): number {
  const s = sentences[idx];
  if (!s) return -Infinity;
  let score = 0;

  if (s.gapBefore > FRESH_START_PAUSE) score += 12; // clean entry after a pause
  if (HOOK_WORDS.includes(firstWord(s.text))) score += 14;
  if (HOOK_RE.test(s.words.slice(0, 7).map((w) => w.text).join(" "))) score += 6;

  if (ANAPHORA_HEAD.has(firstWord(s.text))) score -= 22; // references missing context

  const prev = sentences[idx - 1];
  if (prev && !prev.endsTerminal && s.gapBefore < 0.25) score -= 18; // mid-sentence

  return score;
}

/** Interest/peak strength of a single sentence — the "something happens here". */
export function interestScore(sentences: Sentence[], idx: number): number {
  const s = sentences[idx];
  if (!s) return 0;
  let score = 0;
  for (const re of HOOK_RES) if (re.test(s.text)) score += 5;
  if (/\?/.test(s.text)) score += 7; // poses a question
  if (/\d/.test(s.text)) score += 6; // concrete number / statistic
  if (/!/.test(s.text)) score += 4; // emphatic delivery
  if (s.words.length >= 6 && s.words.length <= 30) score += 4; // substantive, not filler
  return score;
}

// --- boundary refinement ----------------------------------------------------

export interface RefineInput {
  sentences: Sentence[];
  /** Rough start of the idea (seconds). */
  roughStart: number;
  /** Where the provider judged that the idea resolves (seconds). Omit when there
   *  was no such judgment; the best-scoring ending is then used. */
  resolutionEnd?: number;
  /** The interesting moment the clip is built around (seconds). */
  peakStart: number;
  peakEnd: number;
  minSeconds: number;
  maxSeconds: number;
  durationSec: number;
}

export interface RefinedClip {
  start: number;
  end: number;
  startIdx: number;
  endIdx: number;
  peakIdx: number;
  endingQuality: number; // endingScore at the chosen end
  startQuality: number; // startScore at the chosen start
}

function containingIndex(sentences: Sentence[], t: number): number {
  // Last sentence that starts at or before t (floor), clamped to range.
  let idx = 0;
  for (let i = 0; i < sentences.length; i++) {
    if (sentences[i]!.start <= t + 0.001) idx = i;
    else break;
  }
  return idx;
}

/** Reward clips that land in a comfortable duration band and gently penalize
 *  overly long clips so trailing filler doesn't get swept in. */
function durationComfort(len: number, min: number, max: number): number {
  const idealLow = min + (max - min) * 0.35;
  const idealHigh = max - (max - min) * 0.1;
  if (len < min) return -20;
  if (len <= idealLow) return 6 + ((len - min) / Math.max(1, idealLow - min)) * 6; // ramp up to band
  if (len <= idealHigh) return 12; // in the sweet spot
  return 12 - (len - idealHigh) * 0.9; // past the band: discourage trailing content
}

/** Where a clip opening on this sentence starts: just before its first word, but
 *  never inside the previous one. */
function cutIn(sentences: Sentence[], idx: number): number {
  const s = sentences[idx]!;
  return Math.max(0, s.start - Math.min(START_PAD, s.gapBefore));
}

/** Where a clip ending on this sentence stops: after its last word and any
 *  reaction to it, but never inside the next one. */
function cutOut(sentences: Sentence[], idx: number, durationSec: number): number {
  const s = sentences[idx]!;
  const next = sentences[idx + 1]?.start ?? Infinity;
  const tail = Math.min(MAX_END_PAD, Math.max(END_PAD, s.gapAfter / 2));
  const reaction = Math.min(s.reactionEnd ?? 0, s.end + MAX_REACTION);
  const end = Math.min(Math.max(s.end + tail, reaction), next);
  return durationSec > 0 ? Math.min(durationSec, end) : end;
}

function resolutionCost(end: number, resolutionEnd: number | undefined): number {
  if (resolutionEnd === undefined) return 0;
  const miss = end - resolutionEnd;
  const beyond = Math.max(0, Math.abs(miss) - RESOLUTION_SLACK);
  return beyond * (miss < 0 ? EARLY_END_COST : LATE_END_COST);
}

/**
 * The core of the system. Given a provider's rough timestamps, choose the
 * start/end pair that reads as an intentionally edited clip: a clean entry at or
 * before the peak, and the best ending at or after it.
 *
 * Start and end are chosen together because the limits apply to the pair. When
 * an idea is longer than the maximum, moving the start up to the peak can keep
 * the resolution, which picking the start first would rule out.
 *
 * The result is always between minSeconds and maxSeconds long. Returns null only
 * when that is impossible because the video itself is shorter than minSeconds.
 */
export function refineBoundaries(input: RefineInput): RefinedClip | null {
  const { sentences, minSeconds, maxSeconds, durationSec, resolutionEnd } = input;
  if (sentences.length === 0) return null;
  const videoEnd = durationSec > 0 ? durationSec : sentences[sentences.length - 1]!.end;
  if (videoEnd < minSeconds) return null;

  const roughStartIdx = containingIndex(sentences, input.roughStart);
  const peakStartIdx = containingIndex(sentences, input.peakStart);
  // A "peak" longer than a whole clip can't be kept in one piece; keep its start.
  let peakEndIdx = Math.max(peakStartIdx, containingIndex(sentences, input.peakEnd));
  while (
    peakEndIdx > peakStartIdx &&
    cutOut(sentences, peakEndIdx, durationSec) - cutIn(sentences, peakStartIdx) > maxSeconds
  ) {
    peakEndIdx--;
  }

  let best: { startIdx: number; endIdx: number; value: number } | null = null;
  // Starting points near the stated one first; reach further back only when
  // nothing there is long enough (a peak in the last seconds of the video).
  const nearLo = Math.max(0, Math.min(roughStartIdx, peakStartIdx) - 2);
  for (const lo of nearLo > 0 ? [nearLo, 0] : [0]) {
    for (let i = peakStartIdx; i >= lo; i--) {
      const start = cutIn(sentences, i);
      if (cutOut(sentences, peakEndIdx, durationSec) - start > maxSeconds) break;
      const startValue =
        startScore(sentences, i) - Math.abs(i - roughStartIdx) * START_SHIFT_COST;
      for (let j = peakEndIdx; j < sentences.length; j++) {
        const len = cutOut(sentences, j, durationSec) - start;
        if (len > maxSeconds) break;
        if (len < minSeconds) continue;
        const value =
          startValue +
          endingScore(sentences, j) +
          durationComfort(len, minSeconds, maxSeconds) -
          resolutionCost(sentences[j]!.end, resolutionEnd);
        if (!best || value > best.value) best = { startIdx: i, endIdx: j, value };
      }
    }
    if (best) break;
  }

  if (!best) return windowAroundPeak(input, videoEnd, peakStartIdx);

  const { startIdx, endIdx } = best;
  return {
    ...roundWithin(
      cutIn(sentences, startIdx), cutOut(sentences, endIdx, durationSec), minSeconds, maxSeconds,
    ),
    startIdx,
    endIdx,
    peakIdx: peakStartIdx,
    endingQuality: endingScore(sentences, endIdx),
    startQuality: startScore(sentences, startIdx),
  };
}

/** Round to centiseconds without letting rounding push the length past a limit. */
function roundWithin(start: number, end: number, min: number, max: number) {
  const s = Math.round(start * 100);
  const e = Math.min(Math.max(Math.round(end * 100), s + Math.ceil(min * 100)), s + Math.floor(max * 100));
  return { start: s / 100, end: e / 100 };
}

/**
 * Last resort, when no run of whole sentences around the peak fits the limits:
 * the peak alone is longer than the maximum, or the speech is too sparse to
 * fill the minimum. Cut between words rather than through one, and let the clip
 * run into silence if it has to.
 */
function windowAroundPeak(
  input: RefineInput,
  videoEnd: number,
  peakIdx: number,
): RefinedClip {
  const { sentences, minSeconds, maxSeconds } = input;
  const words = sentences.flatMap((s) => s.words);
  const wordStart = (t: number) =>
    [...words].reverse().find((w) => w.start <= t + 0.001)?.start ?? 0;

  // Open on the peak's sentence if that leaves room for the peak itself.
  const sentenceStart = sentences[peakIdx]!.start;
  let start =
    input.peakStart - sentenceStart <= maxSeconds / 2 ? sentenceStart : wordStart(input.peakStart);
  start = Math.max(0, Math.min(start - START_PAD, videoEnd - minSeconds));

  const limit = Math.min(videoEnd, start + maxSeconds);
  const wanted = Math.min(limit, Math.max(start + minSeconds, input.resolutionEnd ?? limit));
  const lastWord = words
    .filter((w) => w.end <= wanted && w.end >= start + minSeconds)
    .at(-1);
  const end = lastWord ? Math.min(limit, lastWord.end + 0.05) : Math.min(limit, start + minSeconds);

  const startIdx = containingIndex(sentences, start + START_PAD);
  const endIdx = Math.max(startIdx, containingIndex(sentences, end - 0.01));
  return {
    ...roundWithin(start, end, minSeconds, maxSeconds),
    startIdx,
    endIdx,
    peakIdx,
    endingQuality: 0,
    startQuality: 0,
  };
}

/** Text spoken between two times, for clips that don't cover whole sentences. */
export function textBetween(sentences: Sentence[], start: number, end: number): string {
  return sentences
    .flatMap((s) => s.words)
    .filter((w) => w.start >= start - 0.01 && w.start < end)
    .map((w) => w.text)
    .join(" ");
}

// --- de-duplication ---------------------------------------------------------

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter((t) => t.length > 2),
  );
}

/** Jaccard similarity of two texts' significant tokens, 0..1. */
export function textSimilarity(a: string, b: string): number {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export interface DedupeItem {
  start: number;
  end: number;
  score: number;
  text: string;
}

/**
 * Greedily keep the highest-scoring, non-overlapping, non-repetitive clips.
 * Removes both time overlaps and clips whose transcript is too similar to one
 * already chosen (the same point made twice).
 */
export function dedupeClips<T extends DedupeItem>(
  items: T[],
  maxCount: number,
  simThreshold = 0.6,
): T[] {
  const sorted = [...items].sort((a, b) => b.score - a.score);
  const chosen: T[] = [];
  for (const c of sorted) {
    if (chosen.length >= maxCount) break;
    // Clips that merely share the pause between two sentences don't overlap.
    const overlaps = chosen.some((x) => Math.min(c.end, x.end) - Math.max(c.start, x.start) > 0.6);
    if (overlaps) continue;
    const repeats = chosen.some((x) => textSimilarity(c.text, x.text) >= simThreshold);
    if (repeats) continue;
    chosen.push(c);
  }
  return chosen.sort((a, b) => a.start - b.start);
}
