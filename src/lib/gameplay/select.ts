import type { ClipSuggestion } from "@/types";
import type { AudioMoment, GameEvent, GameplaySignals, GameSegment } from "./types";
import { SHORT_GAME_SEC } from "./engine";

/**
 * Turn the extracted gameplay signals into ranked clip suggestions.
 *
 * The backbone is **audio energy**: on Smash footage the loudest moments are the
 * highlights (kills, big hits, crowd pops, commentator spikes), and this works
 * robustly across any game/stage/overlay — unlike reading the on-screen HUD,
 * which is brittle. Each prominent audio peak becomes a clip that opens on the
 * build-up and resolves just after the pop.
 *
 * When HUD OCR is enabled AND produced real games/KOs, those are layered in as
 * *enrichment*: a KO that lines up with an audio peak yields a richer, better-
 * scored clip (with the damage %, zero-to-death, etc.). HUD is never required.
 */

export interface SmashSelectOptions {
  minSeconds: number;
  maxSeconds: number;
  maxSuggestions: number;
}

const SNAP_WINDOW = 1.0; // reach for a scene cut when snapping in/out
const MIN_GAP_SEC = 5; // keep chosen clips spread out
// For an audio-built clip, how much of it sits before the peak (the build-up).
const PRE_RATIO = 0.65;

interface Candidate {
  start: number;
  end: number;
  score: number;
  kind: string;
  comboDamage: number;
  title: string;
  hook: string;
  reason: string;
  preview: string;
}

function nearestCutAfter(cuts: number[], t: number, within: number): number | null {
  for (const c of cuts) if (c >= t && c - t <= within) return c;
  return null;
}
function audioStrengthNear(peaks: AudioMoment[], t: number, tol = 1.5): number {
  let best = 0;
  for (const p of peaks) if (Math.abs(p.t - t) <= tol && p.strength > best) best = p.strength;
  return best;
}

/** Clamp [start,end] to the duration budget and the video bounds, keeping the
 *  anchor (peak/KO) inside. */
function fitWindow(
  start: number,
  end: number,
  anchor: number,
  durationSec: number,
  options: SmashSelectOptions,
): { start: number; end: number } {
  let len = end - start;
  if (len > options.maxSeconds) {
    // Trim, keeping the anchor framed (bias toward the lead-in).
    start = anchor - options.maxSeconds * PRE_RATIO;
    end = start + options.maxSeconds;
  } else if (len < options.minSeconds) {
    const grow = (options.minSeconds - len) / 2;
    start -= grow;
    end += grow;
  }
  start = Math.max(0, start);
  end = durationSec > 0 ? Math.min(durationSec, end) : end;
  len = end - start;
  if (len < options.minSeconds) {
    // Shift inward from whichever bound we hit.
    if (start <= 0) end = Math.min(durationSec || end, start + options.minSeconds);
    else start = Math.max(0, end - options.minSeconds);
  }
  return { start, end };
}

/**
 * End no later than a scene cut, so the clip doesn't bleed into a replay or
 * menu. If that makes it too short, open earlier rather than give up the cut.
 */
function endAtCut(
  window: { start: number; end: number },
  cut: number | null,
  minSeconds: number,
): { start: number; end: number } {
  if (cut === null || cut <= window.start || cut >= window.end) return window;
  const start = Math.max(0, Math.min(window.start, cut - minSeconds));
  return cut - start >= minSeconds ? { start, end: cut } : window;
}

/** A clip built purely from an audio-energy peak. */
function buildAudioCandidate(
  signals: GameplaySignals,
  peak: AudioMoment,
  rank: number,
  options: SmashSelectOptions,
): Candidate | null {
  const target = Math.min(options.maxSeconds, Math.max(options.minSeconds, 16));
  let start = peak.t - target * PRE_RATIO;
  let end = peak.t + target * (1 - PRE_RATIO);
  ({ start, end } = fitWindow(start, end, peak.t, signals.durationSec, options));

  // Snap out just before the next scene cut so we don't bleed into a replay/menu.
  const cutOut = nearestCutAfter(signals.sceneCuts, peak.t, SNAP_WINDOW);
  ({ start, end } = endAtCut({ start, end }, cutOut, options.minSeconds));
  // Open exactly on a cut that falls just inside the window.
  const cutIn = nearestCutAfter(signals.sceneCuts, start, SNAP_WINDOW);
  if (cutIn !== null && cutIn < peak.t && end - cutIn >= options.minSeconds) start = cutIn;

  if (end - start < options.minSeconds - 0.005) return null; // video shorter than a clip

  const score = Math.max(1, Math.min(100, Math.round(45 + peak.strength * 9)));
  const mm = `${Math.floor(peak.t / 60)}:${String(Math.round(peak.t % 60)).padStart(2, "0")}`;
  return {
    start: +start.toFixed(2),
    end: +end.toFixed(2),
    score,
    kind: "hype",
    comboDamage: 0,
    title: `Highlight ${rank + 1}`,
    hook: "Big moment — likely a kill, combo, or crowd reaction",
    reason: `Audio-energy spike at ${mm} (${peak.strength.toFixed(1)}x the baseline loudness) — on Smash footage these are the kills and hype moments. Clip opens on the build-up and resolves just after the pop.`,
    preview: `Loud moment at ${mm} (${peak.strength.toFixed(1)}x baseline).`,
  };
}

/** A clip built from a HUD-derived KO (only when HUD OCR ran and found games). */
function buildHudCandidate(
  signals: GameplaySignals,
  game: GameSegment,
  ev: GameEvent,
  isGameEnding: boolean,
  options: SmashSelectOptions,
): Candidate | null {
  if (ev.kind === "game_end" || !ev.victim) return null;
  const shortGame = game.end - game.start <= SHORT_GAME_SEC;
  const audio = audioStrengthNear(signals.audioPeaks, ev.t);

  let start = ev.sequenceStart - 1.5;
  let end = isGameEnding ? Math.min(game.end + 2, ev.t + 4) : ev.t + 3;
  ({ start, end } = fitWindow(start, end, ev.t, signals.durationSec, options));

  const cutOut = nearestCutAfter(signals.sceneCuts, ev.t, 3);
  ({ start, end } = endAtCut({ start, end }, cutOut, options.minSeconds));
  if (end - start < options.minSeconds - 0.005) return null;

  const combo = ev.comboDamage ?? 0;
  const killPct = ev.killPercent ?? 0;
  let score = 55;
  score += Math.min(20, combo * 0.18);
  if (ev.kind === "zero_to_death") score += 18;
  else if (ev.kind === "low_percent_ko") score += 12;
  if (audio > 0) score += Math.min(12, audio * 3);
  if (isGameEnding) score += 12;
  if (shortGame) score += 8;
  score = Math.max(1, Math.min(100, Math.round(score)));

  const vic = ev.victim === "left" ? "P2" : "P1";
  const title =
    ev.kind === "zero_to_death"
      ? `${vic}: 0-to-death at ${Math.round(killPct)}%`
      : ev.kind === "low_percent_ko"
        ? `${vic}: ${Math.round(killPct)}% early kill`
        : `${vic}: ${Math.round(combo)}% combo → KO`;
  return {
    start: +start.toFixed(2),
    end: +end.toFixed(2),
    score,
    kind: ev.kind,
    comboDamage: combo,
    title: title.slice(0, 120),
    hook: (isGameEnding ? "Game-winning KO" : "KO").slice(0, 200),
    reason: `Detected from the HUD (KO at ${Math.round(killPct)}%${audio > 0 ? ", with a crowd pop" : ""}).`,
    preview: `Game ${game.index + 1}: KO at ${Math.round(killPct)}% (combo ${Math.round(combo)}%).`,
  };
}

/** Greedily keep the best, non-overlapping, spread-out candidates. */
function dedupe(cands: Candidate[], maxCount: number): Candidate[] {
  const sorted = [...cands].sort((a, b) => b.score - a.score);
  const chosen: Candidate[] = [];
  for (const c of sorted) {
    if (chosen.length >= maxCount) break;
    const tooClose = chosen.some(
      (x) => c.start < x.end + MIN_GAP_SEC && c.end > x.start - MIN_GAP_SEC,
    );
    if (tooClose) continue;
    chosen.push(c);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

export function selectSmashClips(
  signals: GameplaySignals,
  durationSec: number,
  options: SmashSelectOptions,
): ClipSuggestion[] {
  void durationSec; // signals.durationSec is authoritative
  const candidates: Candidate[] = [];

  // Primary: audio-energy highlights (strongest first).
  signals.audioPeaks.forEach((peak, i) => {
    const c = buildAudioCandidate(signals, peak, i, options);
    if (c) candidates.push(c);
  });

  // Enrichment: HUD-derived KOs, when HUD OCR ran and produced games.
  for (const game of signals.games) {
    const kos = game.events.filter((e) => e.kind !== "game_end");
    const lastKo = kos[kos.length - 1];
    for (const ev of kos) {
      const c = buildHudCandidate(signals, game, ev, ev === lastKo, options);
      if (c) candidates.push(c);
    }
  }

  const chosen = dedupe(candidates, options.maxSuggestions);
  return chosen.map((c, i) => ({
    start: c.start,
    end: c.end,
    // Renumber "Highlight N" by final playback order for a clean reel.
    title: c.kind === "hype" ? `Highlight ${i + 1}` : c.title,
    hook: c.hook,
    score: c.score,
    reason: c.reason,
    transcriptPreview: c.preview,
  }));
}
