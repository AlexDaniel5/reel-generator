/* Shared domain types used across the transcription, AI, video and job layers. */

export interface TranscriptWord {
  text: string;
  start: number; // seconds
  end: number; // seconds
  /** How sure the recognizer was of it, from 0 to 1, when it says. */
  confidence?: number;
  /** When the subtitle holding this word is on screen. Then `start` and `end` are estimates. */
  shown?: [from: number, to: number];
  /** Who says it, as a number, when several people speak. */
  speaker?: number;
  /** Somebody else speaks at the same time, which hardly any recognizer can untangle. */
  together?: boolean;
  /** Somebody typed it, so it is shown whatever it looks like. */
  typed?: boolean;
}

/** A word corrected by hand. Times are on the source video's clock. */
export interface WordFix {
  /** When the word was heard, */
  start: number;
  /** and as what. Empty for something typed in where nothing was heard, until `end`. */
  heard: string;
  end?: number;
  /** What it says instead: maybe several words, or none. The same as `heard` if that is right. */
  text: string;
}

/** Why a word may be wrong. That another one has no doubt doesn't mean that it is right. */
export interface Doubt {
  why: "heard differently" | "unsure" | "two at once";
  /** What was heard the second time, for this word and those around it with the same `group`. */
  instead?: string;
  group?: number;
}

export interface ReviewedWord {
  start: number;
  end: number;
  heard: string;
  /** What it says now. */
  text: string;
  /** Somebody looked at it. */
  checked: boolean;
  doubt: Doubt | null;
}

/** The words of a clip, to be checked by somebody. */
export interface ClipWords {
  clip: { start: number; end: number };
  words: ReviewedWord[];
  /** Where there is a voice, but no words, and what they may be. */
  gaps: { start: number; end: number; instead: string; text: string }[];
  /** Where somebody speaks very fast. */
  fast: { start: number; end: number }[];
}

export interface TranscriptSegment {
  text: string;
  start: number;
  end: number;
  words?: TranscriptWord[];
}

export interface Transcript {
  text: string;
  language?: string;
  durationSec: number;
  segments: TranscriptSegment[];
  /** "uploaded": subtitles somebody made for the video. "auto": a machine's captions. */
  source?: "uploaded" | "auto" | "speech";
  /** When somebody is speaking, whether or not the words could be made out. */
  voice?: { start: number; end: number }[];
  /** Who is speaking when, as far as that can be told by their voices. */
  turns?: { start: number; end: number; speaker: number }[];
  /** What the video's page says about it (title, description, tags): it spells its names. */
  about?: string;
}

export interface VideoMetadata {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
}

/** A time range within the source video. */
export interface ClipSegment {
  start: number; // seconds
  end: number; // seconds
}

export interface CropSettings {
  // Crop rectangle in source pixels, before scaling to the 9:16 target.
  x: number;
  y: number;
  width: number;
  height: number;
  // Target output dimensions.
  targetWidth: number;
  targetHeight: number;
}

export interface ClipSuggestion {
  start: number;
  end: number;
  title: string;
  hook: string;
  score: number; // 0-100
  reason: string;
  transcriptPreview: string;
  /** What kind of moment it is, for pipelines that classify them. */
  category?: string | null;
  /** Why it was looked at but isn't recommended. Absent or null = recommended. */
  rejected?: string | null;
}

export type JobStatus =
  | "queued"
  | "downloading"
  | "transcribing"
  | "analyzing"
  | "rendering"
  | "completed"
  | "failed";

/** How a reel's subtitles look; "none" leaves them out. */
export const CAPTION_STYLES = ["classic", "bold", "minimal", "highlight", "none"] as const;
export type CaptionStyle = (typeof CAPTION_STYLES)[number];

export const CAPTION_COLORS = ["auto", "red", "yellow", "green", "blue", "pink"] as const;
export const CAPTION_SIZES = ["small", "medium", "large"] as const;
export const CAPTION_POSITIONS = ["top", "middle", "bottom"] as const;
/** Mark each word as it is spoken, or just show the phrase. */
export const CAPTION_MODES = ["word", "phrase"] as const;

/** Carries, with a preview, what there is to know about its captions. */
export const CAPTION_NOTE_HEADER = "X-Caption-Note";

/** Captions the picture already has: decide by how readable they are, or do as told. */
export const CAPTION_EXISTING = ["auto", "keep", "replace"] as const;

/** Adjustments to a caption style. Anything left out is the style's own default. */
export interface CaptionLook {
  color?: (typeof CAPTION_COLORS)[number];
  size?: (typeof CAPTION_SIZES)[number];
  position?: (typeof CAPTION_POSITIONS)[number];
  mode?: (typeof CAPTION_MODES)[number];
  existing?: (typeof CAPTION_EXISTING)[number];
}

export function isCaptionStyle(v: unknown): v is CaptionStyle {
  return typeof v === "string" && (CAPTION_STYLES as readonly string[]).includes(v);
}

/**
 * The kind of video a project contains. This selects which analysis pipeline
 * runs: `talking` uses the transcript/narrative engine; `smash_ultimate` uses
 * the gameplay-signal engine (HUD OCR + audio/scene signals); `gta6` has a
 * vision model watch the footage (lib/highlights). New categories (other games,
 * podcasts, etc.) are added here and branched in the job manager.
 */
export const CLIP_CATEGORIES = ["talking", "smash_ultimate", "gta6"] as const;
export type ClipCategory = (typeof CLIP_CATEGORIES)[number];

export function isClipCategory(v: unknown): v is ClipCategory {
  return typeof v === "string" && (CLIP_CATEGORIES as readonly string[]).includes(v);
}
