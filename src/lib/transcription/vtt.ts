import type { Transcript, TranscriptSegment, TranscriptWord } from "@/types";
import { tokenize } from "./tokens";

/** Parse a VTT timestamp like "00:01:02.500" or "01:02.500" to seconds. */
function ts(v: string): number {
  return v
    .trim()
    .replace(",", ".")
    .split(":")
    .reduce((total, part) => total * 60 + (Number(part) || 0), 0);
}

const TIME = String.raw`(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{3}`;
const CUE_TIME = new RegExp(String.raw`^\s*(${TIME})\s*-->\s*(${TIME})`);
const INLINE_TS = new RegExp(`<(${TIME})>`);

/** A silence this long between cues means the screen was cleared. */
const SCREEN_CLEAR_SEC = 1;

interface RawCue {
  start: number;
  end: number;
  /** Non-blank payload lines, markup intact. */
  lines: string[];
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "",
};

/** Decode in one pass so "&amp;lt;" becomes "&lt;", not "<". */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function plainText(markup: string): string {
  return decodeEntities(markup.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/**
 * Read cues line by line rather than splitting on blank lines: YouTube cues
 * legitimately contain a line holding a single space, and tools that trim
 * trailing whitespace turn that into a blank line inside the cue.
 */
function parseCues(vtt: string): RawCue[] {
  const cues: RawCue[] = [];
  const lines = vtt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let cue: RawCue | null = null;
  let inNote = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const time = CUE_TIME.exec(line);
    if (time) {
      cue = { start: ts(time[1]!), end: ts(time[2]!), lines: [] };
      cues.push(cue);
      inNote = false;
      continue;
    }
    if (!line.trim()) {
      inNote = false;
      continue;
    }
    const afterBlank = i === 0 || !lines[i - 1]!.trim();
    if (afterBlank && /^NOTE(\s|$)/.test(line)) inNote = true;
    if (inNote || !cue) continue; // comments, and the header before the first cue
    // A line directly above a timing line, after a blank, is a cue identifier.
    if (afterBlank && lines[i + 1] !== undefined && CUE_TIME.test(lines[i + 1]!)) continue;
    cue.lines.push(line);
  }
  return cues.filter((c) => c.lines.some((l) => plainText(l)));
}

/**
 * Upper bound on how long a word is spoken for. Auto-captions only record when
 * each word starts; stretching it to the next word's start would hide the
 * pauses that sentence detection depends on.
 */
function spokenSeconds(token: string): number {
  return Math.min(1.2, 0.1 + 0.06 * token.length);
}

/** Spread tokens evenly over a window (the best we can do without timings). */
function spread(tokens: string[], start: number, end: number): TranscriptWord[] {
  const per = Math.max(0.05, (end - start) / tokens.length);
  return tokens.map((text, i) => ({
    text,
    start: +(start + i * per).toFixed(3),
    end: +(start + (i + 1) * per).toFixed(3),
  }));
}

/** Words of a line whose markup carries per-word start times. */
function timedWords(line: string, cue: RawCue): TranscriptWord[] {
  const parts = line.split(new RegExp(INLINE_TS, "g")); // [lead, ts1, text1, ts2, text2, …]
  const words: TranscriptWord[] = [];
  let at = cue.start;
  for (let i = 0; i < parts.length; i += 2) {
    if (i > 0) at = Math.max(at, ts(parts[i - 1]!));
    const tokens = tokenize(plainText(parts[i]!));
    if (tokens.length === 0) continue;
    const next = parts[i + 1] !== undefined ? ts(parts[i + 1]!) : Infinity;
    const natural = tokens.reduce((sum, t) => sum + spokenSeconds(t), 0);
    words.push(...spread(tokens, at, Math.min(at + natural, Math.max(next, at + 0.05))));
  }
  return words;
}

/**
 * How many of a cue's leading lines were already on screen in the previous cue.
 *
 * YouTube auto-captions scroll: each new line is shown beneath the line before
 * it, so every line appears in two or three consecutive cues. Those repeats are
 * identified by *position* (the previous cue's last lines are this cue's first
 * lines), not by text alone, so a phrase the speaker really says twice is kept.
 * A line with inline word timings is always new; repeats have them stripped.
 */
function carriedLines(shown: string[], lines: { text: string; timed: boolean }[]): number {
  for (let k = Math.min(shown.length, lines.length); k > 0; k--) {
    const tail = shown.slice(-k);
    if (tail.every((text, i) => text === lines[i]!.text && !lines[i]!.timed)) return k;
  }
  return 0;
}

/** Does this track scroll (auto-captions), or is each cue independent? */
function isRolling(cues: RawCue[]): boolean {
  if (cues.some((c) => c.lines.some((l) => INLINE_TS.test(l)))) return true;
  // Auto-captions converted by a tool that drops inline timings still scroll.
  // Their tell is the near-instant cue that re-shows a finished line.
  const holds = cues.filter((c) => c.end - c.start <= 0.05).length;
  return holds > 0 && holds >= cues.length * 0.25;
}

/** Uploaded tracks may overlap cues (two speakers). Play them one at a time so
 *  their words don't interleave. */
function sequential(cues: RawCue[]): RawCue[] {
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const out: RawCue[] = [];
  for (const cue of sorted) {
    const prev = out[out.length - 1];
    if (prev && cue.start - prev.start < 0.05) {
      const fresh = cue.lines.filter((l) => !prev.lines.includes(l));
      prev.lines.push(...fresh);
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }
    if (prev && prev.end > cue.start) prev.end = cue.start;
    out.push({ ...cue, lines: [...cue.lines] });
  }
  return out;
}

function extractWords(rawCues: RawCue[], rolling: boolean): TranscriptWord[] {
  const cues = rolling ? rawCues : sequential(rawCues);
  const words: TranscriptWord[] = [];
  let shown: string[] = [];
  let shownUntil = -Infinity;

  for (const cue of cues) {
    const lines = cue.lines
      .map((markup) => ({ markup, text: plainText(markup), timed: INLINE_TS.test(markup) }))
      .filter((l) => l.text);
    if (cue.start - shownUntil > SCREEN_CLEAR_SEC) shown = [];
    const fresh = lines.slice(rolling ? carriedLines(shown, lines) : 0);
    shown = lines.map((l) => l.text);
    shownUntil = cue.end;

    if (fresh.some((l) => l.timed)) {
      for (const l of fresh) words.push(...timedWords(l.markup, cue));
    } else if (fresh.length > 0) {
      const tokens = tokenize(fresh.map((l) => l.text).join(" "));
      // A lone word that scrolls in is untimed; don't stretch it over the cue.
      const end = rolling && tokens.length === 1 ? cue.start + spokenSeconds(tokens[0]!) : cue.end;
      const shown: [number, number] = [cue.start, cue.end];
      words.push(
        ...spread(tokens, cue.start, Math.max(cue.start + 0.05, end)).map((w) =>
          rolling ? w : { ...w, shown },
        ),
      );
    }
  }

  // Keep the stream ordered and non-overlapping whatever the source said.
  words.sort((a, b) => a.start - b.start);
  for (let i = 0; i + 1 < words.length; i++) {
    const w = words[i]!;
    w.end = Math.max(w.start + 0.02, Math.min(w.end, words[i + 1]!.start));
  }
  return words;
}

/** Divide words into segments at pauses, and at least every 12 words. */
export function groupWords(words: TranscriptWord[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let bucket: TranscriptWord[] = [];
  const flush = () => {
    if (bucket.length === 0) return;
    segments.push({
      text: bucket.map((w) => w.text).join(" "),
      start: bucket[0]!.start,
      end: bucket[bucket.length - 1]!.end,
      words: bucket,
    });
    bucket = [];
  };
  for (const w of words) {
    const prev = bucket[bucket.length - 1];
    if (prev && (w.start - prev.end > 0.8 || bucket.length >= 12)) flush();
    bucket.push(w);
  }
  flush();
  return segments;
}

/**
 * Convert a WebVTT caption file into our Transcript shape. Handles both
 * YouTube auto-captions (inline word timings, scrolling repeated lines) and
 * uploaded subtitle tracks (independent cues without word timings).
 */
export function parseVttToTranscript(vtt: string, durationSec: number): Transcript {
  const cues = parseCues(vtt);
  // Only machines make subtitles that scroll or time every word.
  const rolling = isRolling(cues);
  const segments = groupWords(extractWords(cues, rolling));
  const end = segments.length > 0 ? segments[segments.length - 1]!.end : 0;
  return {
    text: segments.map((s) => s.text).join(" "),
    language: "en",
    durationSec: durationSec > 0 ? durationSec : end,
    segments,
    source: rolling ? "auto" : "uploaded",
  };
}
