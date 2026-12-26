import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { prisma } from "@/lib/db";
import { limitRenders } from "@/lib/jobs/render-queue";
import { logger } from "@/lib/logger";
import { getStorage } from "@/lib/storage";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";

/**
 * Render a saved live clip as a 9:16 reel with the existing render pipeline
 * (title band + letterbox/crop). Live clips have no transcript, so no burned
 * captions — the title carries the context.
 */

/** Renders in progress or waiting, by clip id. Shared like the render queue. */
const holder = globalThis as unknown as { __reelVerticals?: Map<string, Promise<void>> };
const running = (holder.__reelVerticals ??= new Map());

/** Queue a render. Resolves once the clip is marked as rendering, not when done. */
export async function startLiveVerticalRender(clipId: string): Promise<void> {
  if (running.has(clipId)) return;
  // Claim it before the first await, so a second request can't slip in, and mark
  // it before it waits for its turn, so the page and a restart both know.
  const marked = prisma.liveClip
    .update({ where: { id: clipId }, data: { verticalStatus: "rendering" } })
    .then(() => undefined);
  running.set(
    clipId,
    marked
      .then(() => limitRenders(() => renderVertical(clipId)))
      .catch((e) => logger.error("live vertical render crashed", { clipId, cause: e }))
      .finally(() => running.delete(clipId)),
  );
  await marked;
}

/** Resolves when every render this process has started is finished. */
export async function liveVerticalRendersDone(): Promise<void> {
  await Promise.all(running.values());
}

/**
 * Resume renders that a previous server process left unfinished; nothing else
 * would ever move them on. If a live monitor happens to be rendering one of them
 * itself (LIVE_AUTO_VERTICAL), it is rendered twice, with the same result.
 */
export async function recoverLiveVerticalRenders(): Promise<number> {
  const clips = await prisma.liveClip.findMany({
    where: { verticalStatus: "rendering", id: { notIn: [...running.keys()] } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  for (const { id } of clips) await startLiveVerticalRender(id);
  if (clips.length > 0) logger.info("resumed live vertical renders", { renders: clips.length });
  return clips.length;
}

async function renderVertical(clipId: string): Promise<void> {
  let tmpDir: string | null = null;
  try {
    const clip = await prisma.liveClip.findUnique({ where: { id: clipId } });
    if (!clip) return; // deleted while it waited
    const storage = getStorage();
    const src = clip.storagePath && (await storage.localPath(clip.storagePath));
    if (!clip.storagePath || !src) throw new Error("clip file missing");
    const meta = await probeVideo(src);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "live-vert-"));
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
    const { count } = await prisma.liveClip.updateMany({
      where: { id: clipId },
      data: { verticalStatus: "ready", verticalPath: key },
    });
    if (count === 0) await storage.delete(key); // deleted while it rendered
    else logger.info("live vertical render complete", { clipId });
  } catch (e) {
    logger.error("live vertical render failed", { clipId, cause: (e as Error).message });
    await prisma.liveClip.updateMany({ where: { id: clipId }, data: { verticalStatus: "failed" } });
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
