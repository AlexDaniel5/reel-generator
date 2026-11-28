import type { GameEvent, GameSegment, HudSample, Player } from "./types";

/**
 * Deterministic Smash-analysis engine — the gameplay analogue of
 * `src/lib/ai/narrative.ts`. It is pure and cheap (no model calls, no I/O) so it
 * is fully unit-testable and can both drive extraction (segmenting games,
 * locating KO windows to refine-sample) and selection (deriving scored events).
 *
 * The signal is a time-ordered series of HUD readings. Within a single stock a
 * player's damage percentage only ever *rises* (accumulating damage); it snaps
 * back to ~0 when that player is KO'd. So a large downward step in the series is
 * a stock loss, the value just before the drop is the KO percentage, and the
 * accumulation leading up to it is a combo. A lull in the accumulation marks the
 * boundary between neutral and the combo that actually killed — which is where a
 * highlight clip should begin (the peak/KO is later, exactly as the narrative
 * engine separates peak from resolution).
 */

// --- tuning constants -------------------------------------------------------

/** Brief HUD-digit dropouts (KO flashes, OCR misses) shorter than this don't
 *  split a game. */
export const GAP_BRIDGE_SEC = 3;
/** A run of gameplay shorter than this isn't a real game. */
export const MIN_GAME_SEC = 15;
/** A whole game at or under this duration is a "quick kill" highlight. */
export const SHORT_GAME_SEC = 120;
/** Downward step (in %) that counts as a stock loss rather than OCR jitter. */
export const KO_DROP_MIN = 8;
/** Tolerance (in %) for treating a reading as "no real change". */
export const NOISE = 4;
/** A pause in damage at least this long separates the killing combo from
 *  earlier neutral. */
export const STALL_SEC = 2.0;
/** A stock that began at or below this % is "from zero". */
export const ZTD_START_MAX = 6;
/** Minimum combo damage for a from-zero death to count as a zero-to-death. */
export const ZTD_MIN_DAMAGE = 50;
/** Dying at or below this % is a low-percent KO. */
export const LOW_PERCENT_MAX = 55;

// --- player series ----------------------------------------------------------

interface PercentPoint {
  t: number;
  v: number;
}

/** Legible percentages for one player within an optional time window. */
export function playerSeries(
  hud: HudSample[],
  player: Player,
  start = -Infinity,
  end = Infinity,
): PercentPoint[] {
  const out: PercentPoint[] = [];
  for (const h of hud) {
    if (h.t < start || h.t > end) continue;
    const v = player === "left" ? h.pLeft : h.pRight;
    if (v === null || v === undefined) continue;
    out.push({ t: h.t, v });
  }
  return out;
}

// --- game segmentation ------------------------------------------------------

/**
 * Split the HUD timeline into contiguous gameplay runs. Digits-present means
 * a match is live; sustained absence (menu / results / replay) ends a game.
 * Short dropouts are bridged so a single KO flash doesn't fragment a game.
 */
export function segmentGames(
  hud: HudSample[],
  gapBridgeSec = GAP_BRIDGE_SEC,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let runStart: number | null = null;
  let lastLive = -Infinity;

  for (const h of hud) {
    if (runStart !== null && h.t - lastLive > gapBridgeSec) {
      ranges.push({ start: runStart, end: lastLive });
      runStart = null;
    }
    if (h.digitsPresent) {
      if (runStart === null) runStart = h.t;
      lastLive = h.t;
    }
  }
  if (runStart !== null) ranges.push({ start: runStart, end: lastLive });

  return ranges.filter((r) => r.end - r.start >= MIN_GAME_SEC);
}

// --- per-player KO detection ------------------------------------------------

/** Derive KO events for one player (the player is the *victim*) within a game. */
function detectKos(series: PercentPoint[], victim: Player): GameEvent[] {
  if (series.length === 0) return [];
  const events: GameEvent[] = [];

  let max = series[0]!.v;
  let maxT = series[0]!.t;
  // Most recent sample at which damage was seen to increase (or stock start).
  let lastRiseT = series[0]!.t;
  let lastRiseV = series[0]!.v;
  // Start of the combo that is currently accumulating. It advances to the end
  // of a lull, so idle neutral (and time spent at low % before the kill) is
  // excluded and the clip opens on the exchange that actually did the damage.
  let comboStartT = series[0]!.t;
  let comboStartV = series[0]!.v;
  let prevT = series[0]!.t;
  let prevV = series[0]!.v;

  const resetStock = (t: number, v: number) => {
    max = v;
    maxT = t;
    lastRiseT = t;
    lastRiseV = v;
    comboStartT = t;
    comboStartV = v;
  };

  for (let i = 1; i < series.length; i++) {
    const cur = series[i]!;
    const riseSinceLast = cur.v - lastRiseV;

    if (riseSinceLast > NOISE) {
      // Damage went up. If there was a lull before this rise, the killing combo
      // starts at the end of that lull (the sample just before this rise).
      if (cur.t - lastRiseT >= STALL_SEC) {
        comboStartT = prevT;
        comboStartV = prevV;
      }
      lastRiseT = cur.t;
      lastRiseV = cur.v;
      if (cur.v > max) {
        max = cur.v;
        maxT = cur.t;
      }
    } else if (max - cur.v > KO_DROP_MIN) {
      // Percentage snapped down → the victim was KO'd.
      const comboDamage = Math.max(0, max - comboStartV);
      // A zero-to-death is one where the *killing combo* began at ~0% and
      // carried through to the kill — independent of idle time before it.
      const isZtd = comboStartV <= ZTD_START_MAX && comboDamage >= ZTD_MIN_DAMAGE;
      const kind = isZtd
        ? "zero_to_death"
        : max <= LOW_PERCENT_MAX
          ? "low_percent_ko"
          : "ko";
      events.push({
        kind,
        t: cur.t, // first reading showing the reset ≈ KO instant
        sequenceStart: comboStartT,
        victim,
        comboDamage: +comboDamage.toFixed(1),
        killPercent: +max.toFixed(1),
        actionDensity: +(comboDamage / Math.max(0.5, maxT - comboStartT)).toFixed(2),
      });
      resetStock(cur.t, cur.v);
    }
    // else: a small downward wobble within noise — keep the running max.

    prevT = cur.t;
    prevV = cur.v;
  }

  return events;
}

/** All KO events within a game window, both players, time-ordered. */
export function deriveGameEvents(
  hud: HudSample[],
  game: { start: number; end: number },
): GameEvent[] {
  const left = detectKos(playerSeries(hud, "left", game.start, game.end), "left");
  const right = detectKos(playerSeries(hud, "right", game.start, game.end), "right");
  const events = [...left, ...right].sort((a, b) => a.t - b.t);
  // The game resolves on "GAME!": mark its end so the engine can treat the
  // final KO as game-ending and clips can resolve on the results freeze.
  events.push({ kind: "game_end", t: game.end, sequenceStart: game.end });
  return events;
}

/** Build fully-populated game segments from the raw timeline. `gapBridgeSec`
 *  should scale with the sample spacing (keyframe sampling is sparse) so quiet
 *  stretches within a game aren't mistaken for a game boundary. */
export function buildGames(hud: HudSample[], gapBridgeSec = GAP_BRIDGE_SEC): GameSegment[] {
  return segmentGames(hud, gapBridgeSec).map((r, index) => ({
    index,
    start: r.start,
    end: r.end,
    events: deriveGameEvents(hud, r),
  }));
}

// --- refine windows ---------------------------------------------------------

/**
 * Crude, whole-timeline scan for the neighbourhoods of stock losses, used to
 * decide where to re-sample at a higher frame rate. Cheaper than full
 * segmentation and intentionally over-inclusive.
 */
export function findResetWindows(
  hud: HudSample[],
  padBefore = 2.5,
  padAfter = 1.5,
): Array<{ start: number; end: number }> {
  const windows: Array<{ start: number; end: number }> = [];
  for (const player of ["left", "right"] as Player[]) {
    const series = playerSeries(hud, player);
    let max = series[0]?.v ?? 0;
    for (let i = 1; i < series.length; i++) {
      const cur = series[i]!;
      if (cur.v > max) max = cur.v;
      else if (max - cur.v > KO_DROP_MIN) {
        windows.push({ start: Math.max(0, cur.t - padBefore), end: cur.t + padAfter });
        max = cur.v;
      }
    }
  }
  return mergeWindows(windows);
}

function mergeWindows(
  windows: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const w of sorted) {
    const last = merged[merged.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else merged.push({ ...w });
  }
  return merged;
}
