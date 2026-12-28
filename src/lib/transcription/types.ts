import type { Transcript, TranscriptWord } from "@/types";

/** A stretch of a video, in seconds. */
export interface TimeRange {
  start: number;
  end: number;
}

/** A stretch in which somebody speaks. Those of different people may overlap. */
export interface Turn extends TimeRange {
  speaker: number;
}

/** Abstraction over speech-to-text. Implementations must return word- or at
 * least segment-level timestamps. */
export interface TranscriptionProvider {
  readonly name: string;
  /**
   * Whether this provider can turn real speech into text right now. False for
   * the mock (its text is invented) and for a provider with no credentials.
   */
  readonly canTranscribeSpeech: boolean;
  /**
   * Transcribe a video, or only a stretch of it. Times in the result are always
   * on the video's own clock, wherever the stretch begins.
   */
  transcribe(videoPath: string, range?: TimeRange): Promise<Transcript>;
  /**
   * Listen to a stretch in another way, to find out which words to doubt: those that come
   * out differently. Null if that isn't possible.
   */
  hearAgain?(videoPath: string, range: TimeRange): Promise<TranscriptWord[] | null>;
}
