import type { Doubt, TranscriptWord } from "@/types";
import { isFiller, tokenKind } from "./tokens";
import type { TimeRange } from "./types";

/*
 * Which words somebody should look at. A recognizer's own confidence misses most of its
 * mistakes in fast speech. Listening again to the same sound with the noise taken out finds
 * more of them: what was heard differently is often wrong, and what was heard twice seldom.
 * None of this tells what is right.
 */

/** Below this the recognizer was hardly guessing better than that. */
const UNSURE = 0.6;
/** The same word isn't further apart than this. */
const MAX_APART_SEC = 0.6;
/** So many words in a second are hard to follow, for people as well. */
const FAST = 5.5;
/** Over so many words. */
const FAST_WORDS = 8;

const plain = (text: string) =>
  text.toLowerCase().replace(/\u2019/g, "'").replace(/[^\p{L}\p{N}']/gu, "").replace(/^okay$/, "ok");
/** How a phrase sounds in fast speech, whichever way it is written. */
const spoken = (texts: string[]) =>
  texts.map(plain).join("").replace(/goingto/g, "gonna").replace(/wantto/g, "wanna").replace(/gotto/g, "gotta");
const isWord = (w: TranscriptWord) => tokenKind(w.text) === "speech" && !isFiller(w.text) && plain(w.text) !== "";

/** For each word, whether it needs checking, and why. `again`: what the second listening gave. */
export function doubtsAbout(
  words: TranscriptWord[],
  again: TranscriptWord[] | null,
): { doubts: (Doubt | null)[]; missed: (TimeRange & { instead: string })[] } {
  const doubts: (Doubt | null)[] = words.map((w) => {
    if (!isWord(w)) return null;
    if (w.together) return { why: "two at once" };
    return (w.confidence ?? 1) < UNSURE ? { why: "unsure" } : null;
  });
  const missed: (TimeRange & { instead: string })[] = [];
  if (!again || words.length === 0) return { doubts, missed };

  const ours = words.flatMap((w, i) => (isWord(w) ? [i] : []));
  const theirs = again.filter(
    (w) => isWord(w) && w.end > words[0]!.start - 0.2 && w.start < words[words.length - 1]!.end + 0.2,
  );
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...inBoth(ours.map((k) => words[k]!), theirs), [ours.length, theirs.length] as const]) {
    const here = ours.slice(i, nextI);
    const there = theirs.slice(j, nextJ);
    [i, j] = [nextI + 1, nextJ + 1];
    const instead = there.map((w) => w.text).join(" ");
    // "every day" and "everyday" sound the same, and so were heard the same.
    if (spoken(here.map((k) => words[k]!.text)) === spoken(there.map((w) => w.text))) continue;
    for (const k of here) doubts[k] = { why: doubts[k]?.why ?? "heard differently", instead, group: here[0]! };
    if (here.length === 0) missed.push({ start: there[0]!.start, end: there[there.length - 1]!.end, instead });
  }
  return { doubts, missed };
}

/** Pairs of the same word in both lists, in order, as many as possible. */
function inBoth(a: TranscriptWord[], b: TranscriptWord[]): [number, number][] {
  const [x, y] = [a, b].map((list) => list.map((w) => plain(w.text)));
  const same = (i: number, j: number) => x![i] === y![j] && Math.abs(a[i]!.start - b[j]!.start) <= MAX_APART_SEC;
  const best = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      best[i]![j] = Math.max(same(i, j) ? 1 + best[i + 1]![j + 1]! : 0, best[i + 1]![j]!, best[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (same(i, j) && best[i]![j] === 1 + best[i + 1]![j + 1]!) pairs.push([i++, j++]);
    else if (best[i + 1]![j]! >= best[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/** Where somebody speaks unusually fast. */
export function fastSpeech(words: TranscriptWord[]): TimeRange[] {
  const said = words.filter(isWord);
  const found: TimeRange[] = [];
  for (let i = 0; i + FAST_WORDS <= said.length; i++) {
    const [first, last] = [said[i]!, said[i + FAST_WORDS - 1]!];
    if (FAST_WORDS / Math.max(0.1, last.end - first.start) < FAST) continue;
    const before = found[found.length - 1];
    if (before && first.start <= before.end) before.end = last.end;
    else found.push({ start: first.start, end: last.end });
  }
  return found;
}
