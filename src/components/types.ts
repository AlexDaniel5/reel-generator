import type { CaptionLook, CaptionStyle, WordFix } from "@/types";

export interface JobDto {
  id: string;
  status: string;
  stage: string | null;
  progress: number;
  error: string | null;
}

export interface SuggestionDto {
  id: string;
  order: number;
  start: number;
  end: number;
  title: string;
  hook: string;
  score: number;
  reason: string;
  transcriptPreview: string;
  category: string | null;
  rejected: string | null;
}

export interface ClipDto {
  id: string;
  suggestionId: string | null;
  title: string;
  start: number;
  end: number;
  captionStyle: CaptionStyle | string;
  captionLook: CaptionLook;
  /** Words of its captions that were corrected by hand. */
  wordFixes: WordFix[];
  status: string;
  error: string | null;
  /** Something to know about the finished reel's subtitles. */
  note: string | null;
  hasVideo: boolean;
  /** Changes whenever the clip does, so a re-rendered video isn't served from cache. */
  updatedAt: string;
}

export interface SourceVideoDto {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  storagePath: string;
}

export interface ProjectDetailDto {
  id: string;
  url: string;
  title: string | null;
  category: string;
  status: string;
  error: string | null;
  hasTranscript: boolean;
  job: JobDto | null;
  sourceVideo: SourceVideoDto | null;
  suggestions: SuggestionDto[];
  clips: ClipDto[];
}
