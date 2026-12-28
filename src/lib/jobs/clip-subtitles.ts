import type { GeneratedClip } from "@prisma/client";
import { prisma } from "@/lib/db";
import { errors } from "@/lib/errors";
import { getStorage } from "@/lib/storage";
import { getTranscriptionProvider } from "@/lib/transcription";
import { hearClipAgain } from "@/lib/transcription/clip";
import { reviewWords, toCheck } from "@/lib/transcription/review";
import { readLook } from "@/lib/video/caption-look";
import { prepareSubtitles, type Subtitles } from "@/lib/video/subtitles";
import {
  isCaptionStyle,
  type CaptionLook,
  type CaptionStyle,
  type ClipWords,
  type Transcript,
  type VideoMetadata,
  type WordFix,
} from "@/types";

/** Everything a clip's subtitles are made of, and what they are made for. */
export interface PreparedClip extends Subtitles {
  sourcePath: string;
  metadata: VideoMetadata;
  style: CaptionStyle;
  look: CaptionLook;
}

/** The subtitles of a clip in the database. Whatever was found out before is remembered. */
export async function subtitlesFor(clip: GeneratedClip, fixes: WordFix[]): Promise<PreparedClip> {
  const [source, row] = await Promise.all([
    prisma.sourceVideo.findUnique({ where: { projectId: clip.projectId } }),
    prisma.transcript.findUnique({ where: { projectId: clip.projectId } }),
  ]);
  const sourcePath = source && (await getStorage().localPath(source.storagePath));
  if (!source || !sourcePath) throw errors.render("The source video is missing. Analyze it again.");
  const { durationSec, width, height, fps } = source;
  const metadata = { durationSec, width, height, fps };
  const style = isCaptionStyle(clip.captionStyle) ? clip.captionStyle : "classic";
  const look = readLook(style, clip.captionLook);
  const range = { start: clip.startSec, end: clip.endSec };
  const transcriber = getTranscriptionProvider();
  const subtitles = await prepareSubtitles({
    sourcePath,
    metadata,
    clip: range,
    stored: row ? (JSON.parse(row.data) as Transcript) : null,
    title: source.title,
    style,
    look,
    fixes,
    transcriber,
    // reviewOf needs this later, and there is time for it now.
    onHeard: () => void hearClipAgain(sourcePath, range, durationSec, transcriber),
  });
  return { ...subtitles, sourcePath, metadata, style, look };
}

/** Its words, and which of them somebody should check. */
export async function reviewOf(prepared: PreparedClip, fixes: WordFix[]): Promise<ClipWords> {
  const { sourcePath, metadata, clip, heard } = prepared;
  if (!heard) return { clip, words: [], gaps: [], fast: [] };
  const again = await hearClipAgain(sourcePath, clip, metadata.durationSec, getTranscriptionProvider());
  return reviewWords(heard, again, fixes, clip);
}

/** Say on the clip itself that there is something to check, or nobody would look. */
export function noteOnDoubts(review: ClipWords): string | null {
  const n = toCheck(review);
  if (n === 0) return null;
  return `${n === 1 ? "1 word of the subtitles" : `${n} words of the subtitles`} may be wrong. You can check under Edit.`;
}
