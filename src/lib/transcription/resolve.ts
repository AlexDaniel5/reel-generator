import { promises as fs } from "node:fs";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import type { CaptionNeed, VideoSource } from "@/lib/youtube/types";
import type { Transcript } from "@/types";
import { tokenKind, tokenize } from "./tokens";
import { embeddedSubtitles } from "./embedded";
import type { TranscriptionProvider } from "./types";
import { parseVttToTranscript } from "./vtt";

/** What to ask the video source for, given what we could fall back on. */
export function captionNeed(transcriber: TranscriptionProvider): CaptionNeed {
  return transcriber.canTranscribeSpeech ? "optional" : "required";
}

export function hasSpeech(transcript: Transcript): boolean {
  return transcript.segments.some((s) => tokenize(s.text).some((t) => tokenKind(t) === "speech"));
}

/**
 * Get the words spoken in a video: its own captions when it has them (beside the
 * video, or as a track inside it), otherwise real transcription. If neither is
 * possible this throws. It never substitutes placeholder text for a real video,
 * because the result would look like success while every caption, title and clip was
 * made up.
 */
export async function resolveTranscript(
  video: Pick<VideoSource, "localPath" | "subtitlePath" | "synthetic" | "about">,
  durationSec: number,
  transcriber: TranscriptionProvider,
): Promise<Transcript> {
  const about = video.about ? { about: video.about } : {};
  try {
    const vtt = video.subtitlePath
      ? await fs.readFile(video.subtitlePath, "utf8")
      : await embeddedSubtitles(video.localPath);
    if (vtt !== null) {
      const transcript = parseVttToTranscript(vtt, durationSec);
      if (hasSpeech(transcript)) return { ...transcript, ...about };
      logger.warn("source captions contain no speech");
    }
  } catch (e) {
    logger.warn("source captions could not be read", { cause: e });
  }
  if (!transcriber.canTranscribeSpeech && !video.synthetic) throw errors.noCaptions();
  return { ...(await transcriber.transcribe(video.localPath)), ...about };
}
