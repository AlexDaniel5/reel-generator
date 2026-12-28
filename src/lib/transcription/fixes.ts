import type { Transcript, TranscriptWord, WordFix } from "@/types";
import { groupWords } from "./vtt";

/*
 * Words that somebody corrected by hand. They are kept apart from what was heard, and are
 * found again by what was heard and when. So they survive another style, another cut, and
 * listening anew; and a correction whose word is gone simply does nothing.
 */

/** Listening anew may move a word by this much. */
const SAME_PLACE_SEC = 0.3;

const tokens = (text: string) => text.trim().split(/\s+/).filter(Boolean);

/**
 * The fix for each word, where there is one. A fix is about a single word, the nearest that
 * was heard as it says: in "no, no, no" the others are only a moment away.
 */
export function fixesFor(words: Pick<TranscriptWord, "text" | "start">[], fixes: WordFix[]): (WordFix | undefined)[] {
  const out = new Array<WordFix | undefined>(words.length).fill(undefined);
  for (const fix of fixes) {
    if (fix.heard === "") continue;
    let nearest = -1;
    words.forEach((w, i) => {
      const off = Math.abs(w.start - fix.start);
      if (w.text !== fix.heard || off > SAME_PLACE_SEC || out[i]) return;
      if (nearest < 0 || off < Math.abs(words[nearest]!.start - fix.start)) nearest = i;
    });
    if (nearest >= 0) out[nearest] = fix;
  }
  return out;
}

/** Share a stretch of time between words, by their length. */
function during(texts: string[], { start, end }: { start: number; end: number }): TranscriptWord[] {
  const total = texts.reduce((sum, t) => sum + 2 + t.length, 0);
  let at = start;
  return texts.map((text) => {
    const from = at;
    at += ((end - start) * (2 + text.length)) / total;
    return { text, start: +from.toFixed(3), end: +at.toFixed(3), typed: true };
  });
}

/** Words as corrected. Each keeps the time it was heard at, whatever it says now. */
export function applyFixes(words: TranscriptWord[], fixes: WordFix[]): TranscriptWord[] {
  if (fixes.length === 0) return words;
  const byWord = fixesFor(words, fixes);
  const fixed = words.flatMap((w, i) => {
    const fix = byWord[i];
    if (!fix) return [w];
    const { confidence: _, ...rest } = w;
    return during(tokens(fix.text), w).map((part) => ({ ...rest, ...part }));
  });
  // What was typed in where nothing was heard, unless something is by now.
  const added = fixes
    .filter((f) => f.heard === "" && f.end !== undefined && f.end > f.start)
    .filter((f) => !words.some((w) => w.start < f.end! - 0.05 && w.end > f.start + 0.05))
    .flatMap((f) => during(tokens(f.text), { start: f.start, end: f.end! }));
  return [...fixed, ...added].sort((a, b) => a.start - b.start);
}

export function withFixes(transcript: Transcript, fixes: WordFix[]): Transcript {
  if (fixes.length === 0) return transcript;
  const segments = groupWords(applyFixes(transcript.segments.flatMap((s) => s.words ?? []), fixes));
  return { ...transcript, text: segments.map((s) => s.text).join(" "), segments };
}

/** Fixes as kept in the database: null when there are none. */
export function storeFixes(fixes: WordFix[]): string | null {
  const useful = fixes
    .map((f) => ({ ...f, text: tokens(f.text).join(" ") }))
    .filter((f) => f.heard !== "" || f.text !== "")
    .sort((a, b) => a.start - b.start);
  return useful.length > 0 ? JSON.stringify(useful) : null;
}

export function readFixes(stored: string | null): WordFix[] {
  if (!stored) return [];
  try {
    return JSON.parse(stored) as WordFix[];
  } catch {
    return [];
  }
}
