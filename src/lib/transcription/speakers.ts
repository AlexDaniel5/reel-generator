import type { TranscriptWord } from "@/types";
import { isFiller, tokenKind } from "./tokens";
import type { Turn } from "./types";

/*
 * Who says which word. Turns are found by voice alone, to within a few tenths of a second,
 * so they are fitted to the words: speakers change between sentences, or where one pauses.
 */

/** A change of speaker may be this far from where the words suggest it. */
const MAX_OFF_SEC = 0.6;
/** A silence that somebody else may use to begin. */
const BREATH = 0.25;
/** Words in a row by somebody else that are believed even in the middle of a sentence. */
const SURELY = 3;

const overlap = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  Math.min(a.end, b.end) - Math.max(a.start, b.start);

/** Mark each word with who says it, and whether somebody else speaks at the same time. */
export function withSpeakers(words: TranscriptWord[], turns: Turn[] = []): TranscriptWord[] {
  if (new Set(turns.map((t) => t.speaker)).size < 2) return words;
  const spoken = words.map((w) => tokenKind(w.text) === "speech");

  // The same one goes on for as long as they can be heard at all.
  const speakers: (number | undefined)[] = [];
  let current: number | undefined;
  words.forEach((w, i) => {
    const length = Math.max(0.01, w.end - w.start);
    const heard = turns.filter((t) => overlap(t, w) > 0.3 * length);
    if (spoken[i] && heard.length > 0 && !heard.some((t) => t.speaker === current)) {
      current = heard.reduce((a, b) => (overlap(a, w) >= overlap(b, w) ? a : b)).speaker;
    }
    speakers.push(current);
  });

  /** Whether somebody else could begin with the word at `i`. */
  const natural = (i: number) =>
    /[.!?\u2026,;:\u2013\u2014-]["')\]\u201d\u2019]*$/.test(words[i - 1]!.text) ||
    words[i]!.start - words[i - 1]!.end >= BREATH;
  for (let i = 1; i < words.length; i++) {
    const [before, after] = [speakers[i - 1], speakers[i]];
    if (before === after || before === undefined) continue;
    let run = i;
    while (run < words.length && speakers[run] === after) run++;
    const near = [0, 1, -1, 2, -2]
      .map((d) => i + d)
      .find(
        (k) => k > 0 && k < words.length && natural(k) && Math.abs(words[k]!.start - words[i]!.start) <= MAX_OFF_SEC,
      );
    if (near === undefined) {
      if (run - i < SURELY) speakers.fill(before, i, run);
      continue;
    }
    if (near > i) speakers.fill(before, i, Math.min(near, run));
    else speakers.fill(after, near, i);
    i = Math.max(i, near);
  }

  return words.map((w, i) => {
    const heard = new Set(turns.filter((t) => overlap(t, w) > 0.5 * (w.end - w.start)).map((t) => t.speaker));
    return {
      ...w,
      ...(speakers[i] !== undefined ? { speaker: speakers[i] } : {}),
      ...(heard.size > 1 && spoken[i] && !isFiller(w.text) ? { together: true } : {}),
    };
  });
}
