/* Shared domain types used across the transcription, AI, video and job layers. */

export interface TranscriptWord {
  text: string;
  start: number; // seconds
  end: number; // seconds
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

export const CAPTION_STYLES = ["classic", "bold", "minimal", "highlight"] as const;
export type CaptionStyle = (typeof CAPTION_STYLES)[number];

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
