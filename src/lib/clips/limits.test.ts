import { describe, it, expect } from "vitest";
import { selectSmashClips } from "@/lib/gameplay/select";
import type { ClipSuggestion } from "@/types";
import { enforceClipLimits } from "./limits";

const s = (start: number, end: number): ClipSuggestion => ({
  start, end, title: "", hook: "", score: 1, reason: "", transcriptPreview: "",
});
const limits = { minSeconds: 10, maxSeconds: 30 };

describe("enforceClipLimits", () => {
  it("passes good clips through untouched", () => {
    expect(enforceClipLimits([s(5, 25)], 100, limits)).toEqual([s(5, 25)]);
  });
  it("trims long clips and drops short, inverted, NaN and out-of-video ones", () => {
    const out = enforceClipLimits([s(0, 90), s(5, 8), s(50, 40), s(NaN, 20), s(95, 120), s(200, 220)], 100, limits);
    expect(out).toEqual([s(0, 30)]);
  });
});

describe("Smash clips", () => {
  const select = (peaks: number[], cuts: number[], durationSec: number) =>
    selectSmashClips(
      { durationSec, hud: [], games: [], sceneCuts: cuts, audioPeaks: peaks.map((t) => ({ t, strength: 3 })) },
      durationSec, { ...limits, maxSuggestions: 8 },
    );
  it("stay within limits when a scene cut falls right after the peak", () => {
    const [clip] = select([50], [50.4], 100);
    expect(clip!.end).toBeCloseTo(50.4);
    expect(clip!.end - clip!.start).toBeGreaterThanOrEqual(10);
  });
  it("stay within limits at both ends of the video", () => {
    for (const t of [0, 0.5, 99.5, 100]) {
      const [clip] = select([t], [t - 0.3, t + 0.3], 100);
      expect(clip!.end - clip!.start).toBeGreaterThanOrEqual(9.99);
      expect(clip!.end - clip!.start).toBeLessThanOrEqual(30);
    }
  });
  it("are not offered for a video shorter than the minimum", () => {
    expect(select([3], [], 6)).toEqual([]);
  });
});
