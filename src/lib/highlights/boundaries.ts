import type { Sentence } from "@/lib/ai/narrative";
import type { AudioFrame } from "@/lib/live/audio";
import { snapToPause } from "@/lib/live/detector";

export interface CutLimits {
  minSeconds: number;
  maxSeconds: number;
}

const SENTENCE_REACH = 3; // how far a cut may move to avoid splitting a sentence
const PAUSE_REACH = 1; // how far it may move to land on a quiet instant
const PAD = 0.15;

/**
 * Turn the model's whole-second cut into a clean one: not mid-sentence, on a
 * pause where there is one, and within the limits. When a clip is too long the
 * setup gives way, never the ending, because the ending is the point.
 */
export function cleanCut(
  cut: { start: number; moment: number; end: number },
  sentences: Sentence[],
  audio: AudioFrame[],
  durationSec: number,
  { minSeconds, maxSeconds }: CutLimits,
): { start: number; end: number } {
  const clamp = (t: number) => Math.min(durationSec, Math.max(0, t));
  const quiet = (t: number, which: "start" | "end") =>
    snapToPause(audio.filter((f) => Math.abs(f.t / 1000 - t) <= PAUSE_REACH), t * 1000, which) / 1000;

  const spokenOver = (t: number) => sentences.find((s) => s.start < t - 0.1 && s.end > t + 0.1);

  const atEnd = spokenOver(cut.end);
  let end = clamp(
    atEnd && atEnd.end - cut.end <= SENTENCE_REACH ? atEnd.end + PAD : quiet(cut.end, "end"),
  );
  end = clamp(Math.max(end, cut.moment + 1));

  const atStart = spokenOver(cut.start);
  let start = clamp(
    atStart && cut.start - atStart.start <= SENTENCE_REACH ? atStart.start - PAD : quiet(cut.start, "start"),
  );

  if (end - start > maxSeconds) {
    // Open on the first sentence that fits rather than partway through one.
    const earliest = end - maxSeconds;
    const next = sentences.find((s) => s.start - PAD >= earliest && s.start < cut.moment - 1);
    start = next && next.start - PAD - earliest <= SENTENCE_REACH * 2 ? next.start - PAD : earliest;
  }
  if (end - start < minSeconds) {
    start = clamp(end - minSeconds);
    end = clamp(Math.max(end, start + minSeconds));
  }
  return { start: +start.toFixed(2), end: +end.toFixed(2) };
}
