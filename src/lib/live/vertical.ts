import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getStorage } from "@/lib/storage";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";

/**
 * Render a saved live clip as a 9:16 reel with the existing render pipeline
 * (title band + letterbox/crop). Live clips have no transcript, so no burned
 * captions — the title carries the context.
 */
const running = new Set<string>();

export function startLiveVerticalRender(clipId: string): void {
  if (running.has(clipId)) return;
  running.add(clipId);
  void renderVertical(clipId).finally(() => running.delete(clipId));
}

async function renderVertical(clipId: string): Promise<void> {
  const clip = await prisma.liveClip.findUnique({ where: { id: clipId } });
  if (!clip?.storagePath) return;
  const storage = getStorage();
  await prisma.liveClip.update({ where: { id: clipId }, data: { verticalStatus: "rendering" } });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "live-vert-"));
  try {
    const src = await storage.localPath(clip.storagePath);
    if (!src) throw new Error("clip file missing");
    const meta = await probeVideo(src);
    const out = path.join(tmpDir, "vertical.mp4");
    await renderClip({
      sourcePath: src,
      metadata: meta,
      transcript: null,
      start: 0,
      end: meta.durationSec,
      // On a reel the quoted chat line is the hook; drop the "Chat loses it:" label.
      title: /:\s*"(.+)"$/.exec(clip.title)?.[1] ?? clip.title,
      captionStyle: "bold",
      outputPath: out,
    });
    const key = await storage.saveFile(out, clip.storagePath.replace(/\.mp4$/, ".vertical.mp4"));
    await prisma.liveClip.update({ where: { id: clipId }, data: { verticalStatus: "ready", verticalPath: key } });
    logger.info("live vertical render complete", { clipId });
  } catch (e) {
    logger.error("live vertical render failed", { clipId, cause: (e as Error).message });
    await prisma.liveClip.update({ where: { id: clipId }, data: { verticalStatus: "failed" } }).catch(() => {});
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
