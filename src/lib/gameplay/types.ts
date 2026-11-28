/* Shared domain types for the gameplay-signal subsystem.
 *
 * Where the transcript layer produces word timings, this layer produces a typed
 * timeline of what is happening *on screen and in the audio* of a Smash Bros
 * video: HUD damage percentages read via OCR, audio-energy peaks, scene cuts,
 * and the games/events derived from them. The deterministic Smash engine
 * (`engine.ts`) consumes these and emits clip suggestions, exactly as the
 * narrative engine consumes a transcript.
 */

/** Which player a HUD reading / event refers to (left/right of a 2-player HUD). */
export type Player = "left" | "right";

/** One sampled frame's HUD reading. */
export interface HudSample {
  /** Seconds into the video. */
  t: number;
  /** Left player's damage percentage, or null when unreadable/absent. */
  pLeft: number | null;
  /** Right player's damage percentage, or null when unreadable/absent. */
  pRight: number | null;
  /** True when at least one percentage was legible — distinguishes "0%" from
   *  "no HUD on screen" (menu / results / replay wipe). */
  digitsPresent: boolean;
}

export type GameEventKind =
  | "ko" // a stock was taken
  | "zero_to_death" // victim went 0% -> death in one uninterrupted sequence
  | "low_percent_ko" // victim died at a low percentage
  | "game_end"; // the "GAME!" results screen

/** A notable moment within a single game. Mirrors the transcript engine's
 *  separation of the *peak* (the KO instant) from the clip's resolution. */
export interface GameEvent {
  kind: GameEventKind;
  /** The defining instant of the event (the KO / results freeze), in seconds. */
  t: number;
  /** Where the damage sequence leading to the event began (combo start). */
  sequenceStart: number;
  /** The player who was KO'd (undefined for game_end). */
  victim?: Player;
  /** Damage dealt across the uninterrupted climb that led to the KO. */
  comboDamage?: number;
  /** Victim's last legible percentage before the KO. */
  killPercent?: number;
  /** %-increments per second across the climb — a rough execution-speed proxy. */
  actionDensity?: number;
}

/** One match/game within the video. */
export interface GameSegment {
  index: number;
  start: number;
  end: number;
  events: GameEvent[];
}

/** A loud moment in the audio — a crowd pop, a kill confirm, a commentator
 *  spike. `strength` is how many times the baseline energy the peak reached, so
 *  peaks can be ranked. This is the primary highlight signal for Smash footage
 *  (robust across games and far more reliable than reading the HUD). */
export interface AudioMoment {
  t: number;
  strength: number;
}

/** The full extracted signal timeline for a video. */
export interface GameplaySignals {
  durationSec: number;
  /** HUD readings in time order (empty when HUD OCR is disabled). */
  hud: HudSample[];
  /** Audio-energy peaks, ranked by prominence — the primary highlight signal. */
  audioPeaks: AudioMoment[];
  /** Timestamps (s) of detected scene cuts (game/menu/results transitions). */
  sceneCuts: number[];
  /** Games the video was segmented into (empty when HUD OCR is disabled). */
  games: GameSegment[];
}

/** A HUD layout model: where the per-player percentage digits live, as
 *  fractions of the frame (so it is resolution-independent). A future game
 *  (Melee, Rivals) implements this with its own rectangles. */
export interface HudRegion {
  /** Left edge, 0..1 of frame width. */
  x: number;
  /** Top edge, 0..1 of frame height. */
  y: number;
  /** Width, 0..1 of frame width. */
  w: number;
  /** Height, 0..1 of frame height. */
  h: number;
}

export interface HudModel {
  readonly name: string;
  readonly left: HudRegion;
  readonly right: HudRegion;
}

/** Options controlling gameplay extraction + selection. */
export interface GameplayAnalysisOptions {
  minSeconds: number;
  maxSeconds: number;
  maxSuggestions: number;
  /** Coarse sampling rate (fps) for the first HUD/game-segmentation pass. */
  coarseFps: number;
  /** Refine sampling rate (fps) used inside candidate KO windows. */
  refineFps: number;
}
