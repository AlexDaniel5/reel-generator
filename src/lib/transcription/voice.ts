import type { TimeRange } from "./types";

/** Shorter than this it may be a laugh, a breath or a word drawn out. */
const VOICE_SEC = 1.5;

const overlap = (a: TimeRange, b: TimeRange) =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/** How many seconds of `range` somebody is speaking in. */
export const voiceWithin = (range: TimeRange, voice: TimeRange[]) =>
  voice.reduce((sum, v) => sum + overlap(v, range), 0);

/** Where somebody speaks inside `range`, but there are no words for it. */
export function wordlessVoice(words: TimeRange[], voice: TimeRange[], range: TimeRange): TimeRange[] {
  const gaps: TimeRange[] = [];
  let from = range.start;
  for (const w of [...words, { start: range.end, end: range.end }]) {
    if (w.start > from) gaps.push({ start: from, end: Math.min(w.start, range.end) });
    from = Math.max(from, w.end);
  }
  return gaps.flatMap((gap) => {
    const spoken = voice.filter((v) => overlap(v, gap) > 0);
    if (voiceWithin(gap, spoken) < VOICE_SEC) return [];
    return [
      {
        start: Math.max(gap.start, spoken[0]!.start),
        end: Math.min(gap.end, spoken[spoken.length - 1]!.end),
      },
    ];
  });
}
