import type { ClipWords, ReviewedWord, Transcript, TranscriptWord, WordFix } from "@/types";
import { doubtsAbout, fastSpeech } from "./doubts";
import { fixesFor } from "./fixes";
import { isFiller, tokenKind } from "./tokens";
import type { TimeRange } from "./types";
import { wordlessVoice } from "./voice";

/** A stretch that was only heard the second time, or not at all, and what somebody typed for it. */
const typedFor = (range: TimeRange, fixes: WordFix[]) =>
  fixes.find((f) => f.heard === "" && f.start < range.end && (f.end ?? f.start) > range.start);

/**
 * A clip's words as they are to be checked: the ones its captions show, which of them to
 * doubt, and where there may be more. `again`: what listening to it a second time gave.
 */
export function reviewWords(
  transcript: Transcript,
  again: TranscriptWord[] | null,
  fixes: WordFix[],
  clip: TimeRange,
): ClipWords {
  const inClip = (w: TranscriptWord) => {
    const middle = (w.start + w.end) / 2;
    return middle >= clip.start && middle < clip.end;
  };
  const words = transcript.segments
    .flatMap((s) => s.words ?? [])
    .filter((w) => inClip(w) && tokenKind(w.text) === "speech" && !isFiller(w.text));
  const { doubts, missed } = doubtsAbout(words, again?.filter(inClip) ?? null);

  const byWord = fixesFor(words, fixes);
  const reviewed = words.map((w, i): ReviewedWord => {
    const fix = byWord[i];
    return { start: w.start, end: w.end, heard: w.text, text: fix?.text ?? w.text, checked: !!fix, doubt: doubts[i] ?? null };
  });
  const silent = wordlessVoice(words, transcript.voice ?? [], clip);
  const gaps = [
    ...silent.map((g) => ({ ...g, instead: missed.filter((m) => m.start < g.end && m.end > g.start).map((m) => m.instead).join(" ") })),
    ...missed.filter((m) => !silent.some((g) => m.start < g.end && m.end > g.start)),
  ].sort((a, b) => a.start - b.start);
  return {
    clip,
    words: reviewed,
    gaps: gaps.map((g) => {
      const fix = typedFor(g, fixes);
      return { start: g.start, end: g.end, instead: g.instead, text: fix?.text ?? "" };
    }),
    fast: fastSpeech(words),
  };
}

/** How many words somebody should still look at. */
export const toCheck = (review: ClipWords) => review.words.filter((w) => w.doubt && !w.checked).length;
