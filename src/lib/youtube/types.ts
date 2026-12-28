/**
 * How much the caller needs the source's own captions:
 *  - "skip":     not used by this pipeline; don't spend a request on them.
 *  - "optional": nice to have; speech can be transcribed if they are missing.
 *  - "required": there is no other source of words, so fail before downloading
 *                the video if they can't be had.
 */
export type CaptionNeed = "skip" | "optional" | "required";

/**
 * Abstraction over obtaining the source video, so nothing downstream cares
 * where it came from (mock, yt-dlp, or a future provider). A provider produces
 * a temporary local file; the caller probes/stores it, then disposes.
 */
export interface VideoSource {
  /** Absolute path to the downloaded/generated video on local disk. */
  localPath: string;
  /** Best-known human title. */
  title: string;
  /**
   * Absolute path to a WebVTT subtitle file for the video, when one is
   * available (e.g. YouTube auto-captions). Lets the pipeline use real, timed
   * captions without a transcription API.
   */
  subtitlePath?: string;
  /** Title and description from the video's page. They spell the names in it. */
  about?: string;
  /** True for a generated test video, which has no real speech in it. Only then
   *  is placeholder transcript text acceptable. */
  synthetic?: boolean;
  /** Remove any temporary files created by the provider. */
  dispose(): Promise<void>;
}

export interface VideoSourceProvider {
  readonly name: string;
  getVideo(url: string, options?: { captions?: CaptionNeed }): Promise<VideoSource>;
}
