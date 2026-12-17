import type { AudioTimeline } from "./audio";
import type { TickScore } from "./detector";

/**
 * Estimate how many seconds chat trails the content by cross-correlating the
 * chat reaction series (receive time) with stream loudness (content time):
 * when the streamer yells or a clip goes off, chat erupts a few seconds later.
 * Returns null unless the correlation peak is clear enough to trust.
 */
export function estimateLag(
  ticks: TickScore[],
  audio: AudioTimeline,
  minLag: number,
  maxLag: number,
): { lagSec: number; corr: number } | null {
  if (ticks.length < 300) return null;
  const t0 = ticks[0]!.t - maxLag;
  const t1 = ticks[ticks.length - 1]!.t;
  const loud = new Map<number, number>();
  for (const s of audio.seconds(t0, t1)) if (s.rmsDb > -70) loud.set(s.t, s.rmsDb);
  if (loud.size < 240) return null;

  // Use first differences of the reaction series: we care about *onsets*.
  const react = new Map<number, number>();
  for (let i = 1; i < ticks.length; i++) react.set(ticks[i]!.t, ticks[i]!.react - ticks[i - 1]!.react);

  const results: Array<{ lag: number; corr: number }> = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [t, r] of react) {
      const a = loud.get(t - lag);
      if (a === undefined) continue;
      xs.push(r);
      ys.push(a);
    }
    if (xs.length < 200) continue;
    results.push({ lag, corr: pearson(xs, ys) });
  }
  if (results.length < 3) return null;
  const best = results.reduce((a, b) => (b.corr > a.corr ? b : a));
  const sorted = results.map((r) => r.corr).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  if (best.corr < 0.08 || best.corr - median < 0.04) return null;
  return { lagSec: best.lag, corr: Math.round(best.corr * 1000) / 1000 };
}

function pearson(x: number[], y: number[]): number {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}
