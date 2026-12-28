import type { Transcript, TranscriptWord } from "@/types";
import { isFiller, tokenKind, tokenize } from "@/lib/transcription/tokens";

/*
 * Which words are on screen together, and when. How they look is decided in
 * captions.ts.
 */

/** A single on-screen caption with clip-relative timing. */
export interface CaptionCue {
  start: number; // seconds, relative to clip start
  end: number;
  text: string;
  /** The words in `text`, each with the time it is spoken. */
  words: TranscriptWord[];
}

export interface CaptionOptions {
  maxWordsPerCue?: number;
  /** Whether a caption is short enough to show at full size (see captionFits). */
  fits?: (text: string) => boolean;
}

const MAX_WORDS = 5;
const MAX_SECONDS = 3.5;
/** A silence that always starts a new caption. */
const PAUSE = 0.6;
/** A gap up to this long is bridged: clearing the screen for it would flicker. */
const BRIDGE = 0.7;
/** When a longer silence follows, how long the caption stays, */
const LINGER = 0.35;
/** and for how long it is shown at least, so a single word can be read. */
const MIN_SHOWN = 0.8;
/** With no silence to use, a caption gets this long by holding up the next one, */
const MIN_BEFORE_NEXT = 0.32;
/** though never by more than this, which can't be noticed. */
const MAX_HELD_UP = 0.08;

interface SpokenWord extends TranscriptWord {
  /** The transcript marks a change of speaker right before this word. */
  newSpeaker?: boolean;
}

/** A segment's words, spreading its text evenly when it has no word timings. */
function segmentWords(seg: Transcript["segments"][number]): TranscriptWord[] {
  if (seg.words && seg.words.length > 0) return seg.words;
  const tokens = tokenize(seg.text);
  const per = Math.max(0.01, seg.end - seg.start) / Math.max(1, tokens.length);
  return tokens.map((text, i) => ({
    text,
    start: seg.start + i * per,
    end: seg.start + (i + 1) * per,
  }));
}

/**
 * Words spoken inside [clipStart, clipEnd]. A word cut by the clip's edge
 * belongs to whichever side holds most of it, so a clip never opens with the
 * tail of the previous sentence on screen.
 */
function wordsInRange(transcript: Transcript, clipStart: number, clipEnd: number): SpokenWord[] {
  const words: SpokenWord[] = [];
  let newSpeaker = false;
  for (const w of transcript.segments.flatMap(segmentWords).sort((a, b) => a.start - b.start)) {
    const middle = (w.start + w.end) / 2;
    if (middle < clipStart || middle >= clipEnd) continue;
    const kind = tokenKind(w.text);
    if (kind === "speaker" && !w.typed) newSpeaker = true;
    if (!w.typed && (kind !== "speech" || isFiller(w.text))) continue;
    const before = words[words.length - 1]?.speaker;
    if (before !== undefined && w.speaker !== undefined && w.speaker !== before) newSpeaker = true;
    words.push(newSpeaker ? { ...w, newSpeaker } : w);
    newSpeaker = false;
  }
  return words;
}

// --- where captions break -----------------------------------------------------

const set = (words: string) => new Set(words.split(" "));
/** Words that lean on the next one: "the | table" reads as a mistake. */
const LEANS_FORWARD = set(
  "a an the my your his her its our their this that these those some any every each no " +
    "of to in on at by for from with into onto about as than over under between through without " +
    "and or but nor so if when while because although since until unless where which who whose " +
    "i you he she it we they i'm you're he's she's it's we're they're i've you've we've they've " +
    "i'll you'll he'll she'll it'll we'll they'll i'd you'd he'd she'd we'd they'd there's that's what's let's " +
    "is are was were am be been being do does did have has had will would can could should must might may " +
    "not don't doesn't didn't isn't aren't wasn't weren't can't couldn't won't wouldn't shouldn't " +
    "very really so too more most just only other another such same own first last next few quite pretty " +
    "gonna wanna gotta how what why uh um mr mrs ms dr st",
);
/** Words a new thought often begins with, so a good place to break before. */
const OPENS_PHRASE = set(
  "and but or so because if when while where which who that than then to in on at by for from with without into about as like before after until during since",
);
/** Words that complete the one before: "put | it" reads as a mistake. */
const LEANS_BACK = set("it me him them us up down out off back away too either anymore");
const ABBREVIATION = /^(mr|mrs|ms|dr|st|vs|jr|sr|prof|etc|e\.g|i\.e)\.$/i;

const plain = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
export const endsSentence = (w: string) => /[.!?\u2026]["')\]\u201d\u2019]*$/.test(w) && !ABBREVIATION.test(w);
const endsClause = (w: string) => /[,;:\u2013\u2014-]["')\]\u201d\u2019]*$/.test(w);

/** Always break here: another sentence, another speaker, or a real silence. */
function mustBreak(w: SpokenWord, next: SpokenWord): boolean {
  return !!next.newSpeaker || next.start - w.end > PAUSE || endsSentence(w.text);
}

/** How unnatural it would be to break between two words. Lower is better. */
function breakCost(w: TranscriptWord, next: TranscriptWord): number {
  const [a, b] = [plain(w.text), plain(next.text)];
  const gap = next.start - w.end;
  let cost = 1; // fewer captions are calmer, all else being equal
  if (endsClause(w.text)) cost -= 2.5;
  else if (LEANS_FORWARD.has(a)) cost += 2.5;
  if (gap > 0.12) cost -= Math.min(2, gap * 6); // the speaker paused here
  if (OPENS_PHRASE.has(b)) cost -= 1;
  if (LEANS_BACK.has(b)) cost += 1.5;
  if (!endsClause(w.text)) {
    // Keep names ("Stephen Hawking", "Mark I") and amounts ("12 pounds") whole.
    if (/^\p{Lu}/u.test(w.text) && a !== "i" && /^\p{Lu}/u.test(next.text)) cost += 2.5;
    if (/^[\d$£€]/.test(w.text)) cost += 3;
  }
  return cost;
}

/** How awkward these words are as one caption, or Infinity if not allowed. */
function captionCost(
  words: TranscriptWord[],
  shownUntil: number,
  maxWords: number,
  fits: (text: string) => boolean,
): number {
  const n = words.length;
  if (n === 1) return 2.2 + tooBrief(shownUntil - words[0]!.start);
  const seconds = words[n - 1]!.end - words[0]!.start;
  if (n > maxWords || seconds > MAX_SECONDS || !fits(words.map((w) => w.text).join(" "))) {
    return Infinity;
  }
  let cost = [0, 0, 0.4, 0, 0, 0.3][n] ?? 0.3;
  // Running over a comma or a breath joins two thoughts.
  for (let i = 0; i + 1 < n; i++) {
    if (endsClause(words[i]!.text)) cost += 1.2;
    if (words[i + 1]!.start - words[i]!.end > 0.3) cost += 1;
  }
  return cost + tooBrief(shownUntil - words[0]!.start) + Math.max(0, seconds - 2.2);
}

/** Reading takes time: about a third of a second for even one word. */
const tooBrief = (seconds: number) =>
  Math.max(0, 0.7 - seconds) * 6 + Math.max(0, 0.35 - seconds) * 15;

/** Split a run of words into captions, choosing the most natural set of breaks. */
function groupRun(run: SpokenWord[], runShownUntil: number, opts: Required<CaptionOptions>) {
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }];
  for (let end = 1; end <= run.length; end++) {
    let choice = { cost: Infinity, from: end - 1 };
    for (let from = Math.max(0, end - opts.maxWordsPerCue); from < end; from++) {
      const cost =
        best[from]!.cost +
        (from > 0 ? breakCost(run[from - 1]!, run[from]!) : 0) +
        captionCost(run.slice(from, end), run[end]?.start ?? runShownUntil, opts.maxWordsPerCue, opts.fits);
      if (cost < choice.cost) choice = { cost, from };
    }
    best.push(choice);
  }
  const groups: SpokenWord[][] = [];
  for (let end = run.length; end > 0; end = best[end]!.from) groups.unshift(run.slice(best[end]!.from, end));
  return groups;
}

/**
 * Build timed captions for a clip. Captions never overlap (they share one spot
 * on screen), and each appears when its first word is spoken.
 */
export function buildCaptionCues(
  transcript: Transcript,
  clipStart: number,
  clipEnd: number,
  options: CaptionOptions = {},
): CaptionCue[] {
  const opts = { maxWordsPerCue: MAX_WORDS, fits: () => true, ...options };
  const words = wordsInRange(transcript, clipStart, clipEnd);
  const groups: SpokenWord[][] = [];
  let from = 0;
  words.forEach((w, i) => {
    const next = words[i + 1];
    if (next && !mustBreak(w, next)) return;
    groups.push(...groupRun(words.slice(from, i + 1), next?.start ?? Math.min(clipEnd, w.end + LINGER), opts));
    from = i + 1;
  });

  const starts: number[] = [];
  for (const [first] of groups) {
    const earliest = (starts[starts.length - 1] ?? -Infinity) + MIN_BEFORE_NEXT;
    starts.push(Math.min(Math.max(first!.start, earliest), first!.start + MAX_HELD_UP));
  }

  const length = clipEnd - clipStart;
  return groups
    .map((group, i) => {
      const start = starts[i]!;
      const spokenEnd = group[group.length - 1]!.end;
      const next = starts[i + 1] ?? Infinity;
      const end =
        next - spokenEnd < BRIDGE ? next : Math.min(next, Math.max(spokenEnd + LINGER, start + MIN_SHOWN));
      return {
        text: group.map((w) => w.text).join(" "),
        start: Math.max(0, start - clipStart),
        end: Math.min(length, end - clipStart),
        words: group.map((w) => ({
          text: w.text,
          start: Math.max(0, w.start - clipStart),
          end: Math.min(length, w.end - clipStart),
        })),
      };
    })
    .filter((c) => c.end > c.start && c.text.trim().length > 0);
}

// --- which word is lit --------------------------------------------------------

/** No word is lit for less than this: a shorter flash can't be followed. */
const MIN_LIT = 0.1;
/** To allow that, a word may light up this much late. Beyond it, two go together. */
const MAX_LATE = 0.08;
/** A lit word goes out this long after it was said, */
const AFTERGLOW = 0.08;
/** unless the next one follows so soon that going dark would only flicker. */
const DARK_GAP = 0.2;

/** A stretch of a caption during which the same words are lit (maybe none). */
export interface LitStep {
  start: number;
  end: number;
  lit: number[]; // indexes into cue.words
}

/**
 * Follow the voice through a caption: each word is lit from the moment it begins
 * until the next one does, or until it has been said if a pause follows.
 * The steps cover the whole caption without gaps.
 */
export function litSteps(cue: CaptionCue): LitStep[] {
  const spoken: LitStep[] = [];
  cue.words.forEach((w, i) => {
    const previous = spoken[spoken.length - 1];
    const start = previous ? Math.max(w.start, previous.start + MIN_LIT) : cue.start;
    if (previous && start - w.start > MAX_LATE) previous.lit.push(i);
    else spoken.push({ start, end: 0, lit: [i] });
  });
  // The last one may be too brief as well.
  const last = spoken[spoken.length - 1]!;
  if (spoken.length > 1 && cue.end - last.start < MIN_LIT) {
    spoken.pop();
    spoken[spoken.length - 1]!.lit.push(...last.lit);
  }
  return spoken.flatMap((step, i) => {
    const until = spoken[i + 1]?.start ?? cue.end;
    const said = Math.max(cue.words[step.lit[step.lit.length - 1]!]!.end + AFTERGLOW, step.start + MIN_LIT);
    if (until - said < DARK_GAP) return [{ ...step, end: until }];
    return [{ ...step, end: said }, { start: said, end: until, lit: [] }];
  });
}
