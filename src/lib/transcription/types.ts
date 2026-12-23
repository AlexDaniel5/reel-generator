import type { Transcript } from "@/types";

/** Abstraction over speech-to-text. Implementations must return word- or at
 * least segment-level timestamps. */
export interface TranscriptionProvider {
  readonly name: string;
  /**
   * Whether this provider can turn real speech into text right now. False for
   * the mock (its text is invented) and for a provider with no credentials.
   */
  readonly canTranscribeSpeech: boolean;
  transcribe(videoPath: string): Promise<Transcript>;
}
