import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prisma } from "@/lib/db";
import { errors } from "@/lib/errors";
import { createLimiter } from "@/lib/jobs/limiter";
import { getStorage } from "@/lib/storage";
import { getTranscriptionProvider } from "@/lib/transcription";
import { buildCaptionCues } from "@/lib/video/caption-cues";
import { renderClip } from "@/lib/video/render";
import { prepareSubtitles } from "@/lib/video/subtitles";
import type { CaptionLook, CaptionStyle, Transcript, WordFix } from "@/types";

export interface PreviewRequest {
  start: number;
  end: number;
  title: string;
  captionStyle: CaptionStyle;
  look: CaptionLook;
  wordFixes?: WordFix[];
}

/** Long enough to see a few captions go by, short enough to be ready at once. */
const PREVIEW_SECONDS = 5;

const inTurn = createLimiter(1);

/**
 * The first captioned seconds of a clip exactly as they would come out, as a small
 * mp4. It goes through the real renderer, so it can't promise something else, and
 * the words it needs are remembered for the clip itself. Nothing is stored.
 */
export async function renderPreview(
  projectId: string,
  want: PreviewRequest,
  signal?: AbortSignal,
): Promise<{ video: Buffer; note: string | null }> {
  const source = await prisma.sourceVideo.findUnique({ where: { projectId } });
  const sourcePath = source && (await getStorage().localPath(source.storagePath));
  if (!source || !sourcePath) throw errors.notFound("The source video is missing. Analyze it again.");
  const latest = Math.min(want.end, source.durationSec);
  if (latest <= want.start) throw errors.invalidTimestamps();

  return inTurn(async () => {
    // Someone clicking through the styles only wants the last one.
    if (signal?.aborted) throw errors.validation("The preview is no longer needed.");

    const row = await prisma.transcript.findUnique({ where: { projectId } });
    const { clip, transcript, cover, note } = await prepareSubtitles({
      sourcePath,
      metadata: source,
      clip: { start: want.start, end: latest },
      stored: row ? (JSON.parse(row.data) as Transcript) : null,
      title: source.title,
      style: want.captionStyle,
      look: want.look,
      fixes: want.wordFixes,
      transcriber: getTranscriptionProvider(),
    });
    // Skip a silent opening: there would be no caption to look at.
    const firstWords = transcript ? buildCaptionCues(transcript, clip.start, clip.end)[0]?.start ?? 0 : 0;
    const start = Math.max(
      clip.start,
      Math.min(clip.start + firstWords - 0.3, clip.end - PREVIEW_SECONDS),
    );

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-preview-"));
    try {
      const outputPath = path.join(dir, "preview.mp4");
      await renderClip({
        sourcePath,
        metadata: source,
        transcript,
        cover,
        start,
        end: Math.min(clip.end, start + PREVIEW_SECONDS),
        title: want.title,
        captionStyle: want.captionStyle,
        look: want.look,
        draft: true,
        outputPath,
      });
      return { video: await fs.readFile(outputPath), note };
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
