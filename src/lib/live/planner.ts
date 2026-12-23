import type { DetectedMoment } from "./types";

/**
 * Decides which detected moments become clips, independent of I/O so the live
 * monitor and the offline replay make identical choices.
 *
 * - Merge: one bit often triggers several reaction waves (the event, then the
 *   streamer's reaction, then a replay). A moment that overlaps or starts
 *   within `mergeGapMs` of a pending clip extends it, up to `maxMergedMs`.
 *   Clips are held for `holdMs` after their end so follow-up waves can merge.
 * - Dedupe: a moment mostly covered by an already-saved clip is dropped.
 * - Budget: past `maxPerHour` saved clips, only moments that beat the weakest
 *   recent clip by a margin get through.
 */

export interface PlannerOptions {
  mergeGapMs: number;
  maxMergedMs: number;
  holdMs: number;
  maxPerHour: number;
}

export const DEFAULT_PLANNER_OPTIONS: PlannerOptions = {
  mergeGapMs: 10_000,
  maxMergedMs: 60_000,
  // A second wave is only finalised ~15s after its peak; hold long enough to merge it.
  holdMs: 30_000,
  maxPerHour: 12,
};

export interface Pending {
  moment: DetectedMoment;
  /** Wall/replay time the moment (or its last merge) was offered. */
  updatedAt: number;
  merged: number;
}

export type OfferResult =
  | { action: "new"; pending: Pending }
  | { action: "merged"; pending: Pending }
  | { action: "duplicate" }
  | { action: "budget"; floor: number };

export function overlapFrac(a: { clipStart: number; clipEnd: number }, b: { clipStart: number; clipEnd: number }): number {
  const inter = Math.max(0, Math.min(a.clipEnd, b.clipEnd) - Math.max(a.clipStart, b.clipStart));
  const shorter = Math.min(a.clipEnd - a.clipStart, b.clipEnd - b.clipStart);
  return shorter > 0 ? inter / shorter : 0;
}

export class ClipPlanner {
  pending: Pending[] = [];
  saved: Array<{ start: number; end: number; score: number; at: number }> = [];

  constructor(public opts: PlannerOptions = DEFAULT_PLANNER_OPTIONS) {}

  offer(m: DetectedMoment, now: number): OfferResult {
    for (const p of this.pending) {
      const a = p.moment;
      const gap = m.clipStart - a.clipEnd; // negative = overlap
      const gapBefore = a.clipStart - m.clipEnd;
      const near = (gap <= this.opts.mergeGapMs && gapBefore <= this.opts.mergeGapMs);
      const start = Math.min(a.clipStart, m.clipStart);
      const end = Math.max(a.clipEnd, m.clipEnd);
      if (!near) continue;
      if (end - start > this.opts.maxMergedMs) {
        // Too long to merge: if they overlap at all, keep only the stronger
        // one rather than saving two overlapping clips.
        if (overlapFrac(a, m) > 0.1) {
          if (m.score > a.score) p.moment = { ...m };
          p.updatedAt = now;
          return { action: "merged", pending: p };
        }
        continue;
      }
      const best = m.score > a.score ? m : a;
      p.moment = {
        ...best,
        // The first wave sets the context start; the clip must also keep the
        // strongest peak.
        clipStart: start,
        clipEnd: end,
        score: Math.min(100, Math.max(a.score, m.score) + 3), // sustained bits rank a bit higher
        chatSamples: [...new Set([...a.chatSamples, ...m.chatSamples])].slice(0, 14),
        signals: { ...best.signals, waves: (Number(a.signals.waves) || 1) + 1 },
      };
      p.updatedAt = now;
      p.merged++;
      return { action: "merged", pending: p };
    }

    if (this.saved.some((s) => overlapFrac({ clipStart: s.start, clipEnd: s.end }, m) > 0.4)) {
      return { action: "duplicate" };
    }

    const hourAgo = now - 3_600_000;
    const recent = this.saved.filter((s) => s.at > hourAgo);
    if (recent.length >= this.opts.maxPerHour) {
      const floor = Math.min(...recent.map((s) => s.score));
      if (m.score <= floor + 5) return { action: "budget", floor };
    }

    const p: Pending = { moment: { ...m }, updatedAt: now, merged: 0 };
    this.pending.push(p);
    return { action: "new", pending: p };
  }

  /**
   * Pending clips ready to cut: footage is buffered past the end and no merge
   * has happened for `holdMs`. `force` flushes everything (shutdown).
   */
  due(edge: number | null, now: number, force = false): Pending[] {
    const ready = this.pending.filter(
      (p) =>
        force ||
        (edge !== null && edge >= p.moment.clipEnd + 1000 && now - p.updatedAt >= this.opts.holdMs) ||
        now - p.updatedAt > 120_000,
    );
    this.pending = this.pending.filter((p) => !ready.includes(p));
    return ready;
  }

  markSaved(start: number, end: number, score: number, now: number): void {
    this.saved.push({ start, end, score, at: now });
    if (this.saved.length > 500) this.saved.shift();
  }
}
