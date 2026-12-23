import { logger } from "@/lib/logger";
import type { ClipSuggestion } from "@/types";

export interface ClipLimits {
  minSeconds: number;
  maxSeconds: number;
}

const EPSILON = 0.011; // times are stored to the centisecond

/**
 * The final word on suggestion length. Each selection engine already works
 * within the limits; this holds for any engine, present or future, so a bad
 * timestamp from a model can never reach the renderer. Too-long suggestions are
 * trimmed; ones that are too short, or outside the video, are dropped.
 */
export function enforceClipLimits(
  suggestions: ClipSuggestion[],
  durationSec: number,
  { minSeconds, maxSeconds }: ClipLimits,
): ClipSuggestion[] {
  const videoEnd = durationSec > 0 ? durationSec : Infinity;
  return suggestions.flatMap((s) => {
    const start = Math.max(0, s.start);
    const end = Math.min(s.end, videoEnd, start + maxSeconds);
    if (!(end - start >= minSeconds - EPSILON)) {
      logger.warn("dropped a suggestion shorter than the minimum", { start: s.start, end: s.end });
      return [];
    }
    if (s.end - end > EPSILON) {
      logger.warn("trimmed a suggestion to the limits", { start: s.start, end: s.end, newEnd: end });
    }
    return [{ ...s, start, end: Math.round(end * 100) / 100 }];
  });
}
