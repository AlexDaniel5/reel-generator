import { describe, it, expect } from "vitest";
import type { HudSample } from "./types";
import {
  buildGames,
  deriveGameEvents,
  findResetWindows,
  segmentGames,
  MIN_GAME_SEC,
} from "./engine";
import { selectSmashClips } from "./select";

/**
 * A builder for a HUD timeline. `points` is a list of [t, pLeft, pRight]; a null
 * percentage means that reading was absent. `digitsPresent` is derived.
 */
function hud(points: Array<[number, number | null, number | null]>): HudSample[] {
  return points.map(([t, pLeft, pRight]) => ({
    t,
    pLeft,
    pRight,
    digitsPresent: pLeft !== null || pRight !== null,
  }));
}

/** Dense live samples at `fps` across [start,end], holding both players at the
 *  given constants — a quiet stretch of gameplay with no KO. */
function quiet(
  start: number,
  end: number,
  left: number,
  right: number,
  fps = 2,
): Array<[number, number | null, number | null]> {
  const out: Array<[number, number | null, number | null]> = [];
  for (let t = start; t <= end + 1e-9; t += 1 / fps) {
    out.push([+t.toFixed(3), left, right]);
  }
  return out;
}

describe("segmentGames", () => {
  it("splits on a sustained gap and drops runs shorter than the minimum", () => {
    const samples = hud([
      ...quiet(0, 30, 10, 20), // game 1 (31s, live)
      // a 10s gap with no digits (menu / results)
      ...quiet(40, 42, 0, 0).map(([t]) => [t, null, null] as [number, null, null]),
      ...quiet(45, 80, 5, 5), // game 2 (35s, live)
      // a tiny 4s blip — below MIN_GAME_SEC, must be discarded
      ...quiet(100, 104, 0, 0),
    ]);
    const games = segmentGames(samples);
    expect(games.length).toBe(2);
    expect(games[0]!.end - games[0]!.start).toBeGreaterThanOrEqual(MIN_GAME_SEC);
    expect(games[1]!.start).toBeGreaterThanOrEqual(45);
  });
});

describe("KO classification", () => {
  it("detects a zero-to-death (combo from ~0 to a kill, no reset)", () => {
    // Right player idles at 0, then gets comboed 0 -> 120 and dies.
    const samples = hud([
      ...quiet(5, 17.5, 10, 0),
      [18, 10, 0],
      [18.5, 10, 40],
      [19, 10, 80],
      [19.5, 10, 120],
      [20, 10, 0], // reset -> KO
      ...quiet(20.5, 30, 10, 0),
    ]);
    const events = deriveGameEvents(samples, { start: 5, end: 30 }).filter(
      (e) => e.kind !== "game_end",
    );
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(ev.kind).toBe("zero_to_death");
    expect(ev.victim).toBe("right");
    expect(ev.killPercent).toBeCloseTo(120, 0);
    // Opens on the combo (~18s), not on the long idle at 5s.
    expect(ev.sequenceStart).toBeGreaterThanOrEqual(17.5);
    expect(ev.sequenceStart).toBeLessThan(ev.t);
  });

  it("classifies a low-percent KO after a neutral stall", () => {
    const samples = hud([
      [10, 10, 0],
      [10.5, 10, 20], // quick poke to 20
      ...quiet(11, 13, 10, 20), // stall at 20 (>= STALL_SEC)
      [13.5, 10, 45], // combo resumes
      [14, 10, 0], // KO at 45%
      ...quiet(14.5, 26, 10, 0),
    ]);
    const events = deriveGameEvents(samples, { start: 10, end: 26 }).filter(
      (e) => e.kind !== "game_end",
    );
    expect(events.length).toBe(1);
    expect(events[0]!.kind).toBe("low_percent_ko");
    expect(events[0]!.killPercent).toBeLessThanOrEqual(55);
  });

  it("classifies a normal KO when the kill percent is high and not from zero", () => {
    const samples = hud([
      [10, 0, 10],
      [10.5, 30, 10], // left to 30
      ...quiet(11, 13, 30, 10), // stall
      [13.5, 60, 10],
      [14, 90, 10],
      [14.5, 0, 10], // KO at 90%
      ...quiet(15, 27, 0, 10),
    ]);
    const events = deriveGameEvents(samples, { start: 10, end: 27 }).filter(
      (e) => e.kind !== "game_end",
    );
    expect(events.length).toBe(1);
    expect(events[0]!.kind).toBe("ko");
    expect(events[0]!.victim).toBe("left");
  });
});

describe("findResetWindows", () => {
  it("brackets each stock loss", () => {
    const samples = hud([
      ...quiet(0, 5, 0, 0),
      [5.5, 0, 60],
      [6, 0, 0], // reset at ~6
      ...quiet(6.5, 10, 0, 0),
    ]);
    const windows = findResetWindows(samples);
    expect(windows.length).toBe(1);
    expect(windows[0]!.start).toBeLessThan(6);
    expect(windows[0]!.end).toBeGreaterThan(6);
  });
});

describe("selectSmashClips", () => {
  it("opens on the combo, resolves past the KO, and boosts a quick game-ending ZTD", () => {
    const samples = hud([
      ...quiet(5, 17.5, 10, 0),
      [18, 10, 0],
      [18.5, 10, 40],
      [19, 10, 80],
      [19.5, 10, 120],
      [20, 10, 0], // ZTD that ends a short (~25s) game
      ...quiet(20.5, 28, 10, 0),
    ]);
    const games = buildGames(samples);
    expect(games.length).toBe(1);

    const clips = selectSmashClips(
      {
        durationSec: 40,
        hud: samples,
        audioPeaks: [{ t: 19.6, strength: 3 }],
        sceneCuts: [],
        games,
      },
      40,
      { minSeconds: 8, maxSeconds: 30, maxSuggestions: 8 },
    );
    // The HUD KO and the coincident audio peak collapse to one (overlapping) clip,
    // and the richer HUD candidate wins.
    expect(clips.length).toBe(1);
    const c = clips[0]!;
    expect(c.start).toBeLessThan(20); // opens before the KO
    expect(c.end).toBeGreaterThanOrEqual(20); // resolves on/after the KO
    expect(c.end - c.start).toBeGreaterThanOrEqual(8);
    expect(c.end - c.start).toBeLessThanOrEqual(30);
    expect(c.title.toLowerCase()).toContain("0-to-death");
    expect(c.score).toBeGreaterThan(70); // ZTD + game-ending + short game + audio
  });
});

describe("selectSmashClips — audio-first (no HUD)", () => {
  const opts = { minSeconds: 8, maxSeconds: 30, maxSuggestions: 8 };

  it("builds a clip around each prominent audio peak, opening before the pop", () => {
    const clips = selectSmashClips(
      {
        durationSec: 600,
        hud: [],
        audioPeaks: [
          { t: 120, strength: 5 },
          { t: 300, strength: 3.2 },
          { t: 480, strength: 2.5 },
        ],
        sceneCuts: [],
        games: [],
      },
      600,
      opts,
    );
    expect(clips.length).toBe(3);
    for (const c of clips) {
      expect(c.end - c.start).toBeGreaterThanOrEqual(8);
      expect(c.end - c.start).toBeLessThanOrEqual(30);
    }
    // The strongest peak (t=120) gets the highest score, and clips open before it.
    const byStart = [...clips].sort((a, b) => a.start - b.start);
    expect(byStart[0]!.start).toBeLessThan(120);
    expect(byStart[0]!.end).toBeGreaterThan(120);
    expect(Math.max(...clips.map((c) => c.score))).toBeGreaterThan(
      Math.min(...clips.map((c) => c.score)),
    );
  });

  it("drops peaks that sit on top of each other (spacing)", () => {
    const clips = selectSmashClips(
      {
        durationSec: 600,
        hud: [],
        audioPeaks: [
          { t: 120, strength: 5 },
          { t: 121, strength: 4.8 }, // essentially the same moment
          { t: 300, strength: 3 },
        ],
        sceneCuts: [],
        games: [],
      },
      600,
      opts,
    );
    expect(clips.length).toBe(2);
  });
});
