import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { errors, toAppError } from "@/lib/errors";
import { getStorage } from "@/lib/storage";
import { getVideoSourceProvider } from "@/lib/youtube";
import { getTranscriptionProvider } from "@/lib/transcription";
import { captionNeed, resolveTranscript } from "@/lib/transcription/resolve";
import { getClipSelectionProvider, type ClipSelectionProvider } from "@/lib/ai";
import { enforceClipLimits } from "@/lib/clips/limits";
import { analyzeGameplay, selectSmashClips, ultimateHudModel } from "@/lib/gameplay";
import { findHighlights, GTA6, type Highlight } from "@/lib/highlights";
import { getVisionModel, type VisionModel } from "@/lib/vision";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";
import { randomFilename } from "@/utils/fs";
import type { ClipSuggestion, Transcript, VideoMetadata } from "@/types";
import { isCaptionStyle, isClipCategory } from "@/types";
import type { HudRegion } from "@/lib/gameplay/types";
import type { VideoSource } from "@/lib/youtube/types";
import { createLimiter } from "./limiter";
import { limitRenders } from "./render-queue";
import type { ProgressUpdate } from "./types";

/**
 * In-process job manager. The analysis and render pipelines run as background
 * tasks in the same Node process (fine for the MVP / single-node dev). Status is
 * persisted to the database so the UI can poll. Each pipeline is a small, pure
 * sequence of provider calls, so lifting it into a dedicated worker later is a
 * mechanical change.
 */

interface ManagerState {
  /** Analyses in progress or waiting, by project id. */
  analyses: Set<string>;
  /** Renders in progress or waiting, by clip id. `again` = asked for since. */
  renders: Map<string, { again: boolean }>;
  limitAnalyses: ReturnType<typeof createLimiter>;
}

// Next.js can load this module more than once in a process (dev reloads, the
// startup hook), and the limits only mean something if every copy shares them.
const holder = globalThis as unknown as { __reelJobs?: ManagerState };
const state: ManagerState = (holder.__reelJobs ??= {
  analyses: new Set(),
  renders: new Map(),
  limitAnalyses: createLimiter(config.jobs.maxAnalyses),
});

function sourcePath(projectId: string): string {
  return path.posix.join("projects", projectId, "source.mp4");
}
function clipPath(projectId: string, clipId: string): string {
  return path.posix.join("projects", projectId, "clips", `${clipId}.mp4`);
}

async function setJob(jobId: string, u: ProgressUpdate) {
  await prisma.job.update({
    where: { id: jobId },
    data: {
      status: u.status,
      stage: u.stage,
      ...(u.progress !== undefined ? { progress: u.progress } : {}),
    },
  });
}

/** Kick off the analysis pipeline for a project (non-blocking). */
export function startAnalysis(projectId: string, jobId: string): void {
  if (state.analyses.has(projectId)) return;
  state.analyses.add(projectId);
  void state
    .limitAnalyses(() => runAnalysis(projectId, jobId))
    .catch((e) => logger.error("analysis crashed", { projectId, cause: e }))
    .finally(() => state.analyses.delete(projectId));
}

async function runAnalysis(projectId: string, jobId: string): Promise<void> {
  const project = await prisma.project.findUnique({ where: { id: projectId } });
  if (!project) return;

  const storage = getStorage();
  const category = isClipCategory(project.category) ? project.category : "talking";

  let disposeSource: (() => Promise<void>) | null = null;

  try {
    // 1. Download / obtain the source video.
    await prisma.project.update({ where: { id: projectId }, data: { status: "downloading" } });
    await setJob(jobId, { status: "downloading", stage: "Fetching video", progress: 10 });

    // Settle anything that would fail later (a missing API key, say) before
    // spending minutes on the download.
    const selector = category === "talking" ? getClipSelectionProvider() : null;
    const vision = category === "gta6" ? getVisionModel() : null;
    await vision?.ready();
    const video = await getVideoSourceProvider().getVideo(project.url, {
      captions:
        category === "talking"
          ? captionNeed(getTranscriptionProvider())
          : category === "gta6"
            ? "optional" // speech helps explain a moment, but silent ones count too
            : "skip",
    });
    disposeSource = video.dispose;

    // 2. Probe + persist the source into storage.
    const meta = await probeVideo(video.localPath);
    const spath = sourcePath(projectId);
    await storage.saveFile(video.localPath, spath);

    await prisma.sourceVideo.upsert({
      where: { projectId },
      create: {
        projectId,
        storagePath: spath,
        title: video.title,
        durationSec: meta.durationSec,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
      },
      update: {
        storagePath: spath,
        title: video.title,
        durationSec: meta.durationSec,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
      },
    });
    await prisma.project.update({
      where: { id: projectId },
      data: { title: video.title },
    });

    // 3-4. Analyze. The pipeline forks on the project category: talking-head
    // videos go through transcription + the narrative engine; Smash Ultimate
    // videos go through gameplay-signal extraction + the Smash engine; GTA 6
    // videos are watched and judged by a vision model.
    const found =
      selector !== null
        ? await analyzeTalking(projectId, jobId, video, meta, selector)
        : vision !== null
          ? await analyzeGta6(projectId, jobId, video, meta, vision)
          : await analyzeSmash(projectId, jobId, video.localPath, meta);
    const suggestions = enforceClipLimits(
      found,
      meta.durationSec,
      vision !== null ? config.highlights : config.clips,
    );

    // 5. Publish the results and "completed" together, so nobody can see one
    // without the other, even if the process dies right here.
    await prisma.$transaction([
      prisma.clipSuggestion.deleteMany({ where: { projectId } }),
      prisma.clipSuggestion.createMany({
        data: suggestions.map((s, i) => ({
          projectId,
          order: i,
          startSec: s.start,
          endSec: s.end,
          title: s.title,
          hook: s.hook,
          score: s.score,
          reason: s.reason,
          transcriptPreview: s.transcriptPreview,
          category: s.category,
          rejected: s.rejected,
        })),
      }),
      prisma.job.update({
        where: { id: jobId },
        data: { status: "completed", stage: "Analysis complete", progress: 100, error: null },
      }),
      prisma.project.update({
        where: { id: projectId },
        data: { status: "completed", error: null },
      }),
    ]);
    logger.info("analysis complete", { projectId, suggestions: suggestions.length });
  } catch (e) {
    const appErr = toAppError(e);
    logger.error("analysis failed", { projectId, code: appErr.code, cause: appErr.cause });
    await failAnalysis(projectId, jobId, appErr.message).catch(() => {});
  } finally {
    if (disposeSource) await disposeSource().catch(() => {});
  }
}

async function failAnalysis(projectId: string, jobId: string, message: string): Promise<void> {
  await prisma.$transaction([
    prisma.job.update({
      where: { id: jobId },
      data: { status: "failed", stage: message, progress: 100, error: message },
    }),
    prisma.project.update({
      where: { id: projectId },
      data: { status: "failed", error: message },
    }),
  ]);
}

async function saveTranscript(projectId: string, transcript: Transcript): Promise<void> {
  const row = { language: transcript.language, data: JSON.stringify(transcript) };
  await prisma.transcript.upsert({
    where: { projectId },
    create: { projectId, ...row },
    update: row,
  });
}

/**
 * Talking-head analysis: get the real words (source captions, else speech-to-
 * text), then let the clip-selection provider choose moments from them.
 */
async function analyzeTalking(
  projectId: string,
  jobId: string,
  video: VideoSource,
  meta: VideoMetadata,
  selector: ClipSelectionProvider,
): Promise<ClipSuggestion[]> {
  const transcriber = getTranscriptionProvider();

  await prisma.project.update({ where: { id: projectId }, data: { status: "transcribing" } });
  await setJob(jobId, { status: "transcribing", stage: "Transcribing audio", progress: 40 });

  const transcript = await resolveTranscript(video, meta.durationSec, transcriber);
  await saveTranscript(projectId, transcript);

  await prisma.project.update({ where: { id: projectId }, data: { status: "analyzing" } });
  await setJob(jobId, { status: "analyzing", stage: "Finding the best clips", progress: 70 });

  return selector.findClips(transcript, meta.durationSec, {
    minSeconds: config.clips.minSeconds,
    maxSeconds: config.clips.maxSeconds,
    maxSuggestions: config.clips.maxSuggestions,
  });
}

/** Parse an "x,y,w,h" HUD-region override into fractional edges, if valid. */
function parseHudRegion(s: string): Partial<HudRegion> | undefined {
  if (!s) return undefined;
  const parts = s.split(",").map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined;
  const [x, y, w, h] = parts as [number, number, number, number];
  return { x, y, w, h };
}

/**
 * Smash Ultimate analysis: extract gameplay signals (HUD OCR + audio/scene) and
 * run the deterministic Smash engine. No transcript is required — raw gameplay
 * often has none — so transcription is skipped entirely.
 */
async function analyzeSmash(
  projectId: string,
  jobId: string,
  localPath: string,
  meta: VideoMetadata,
): Promise<ClipSuggestion[]> {
  await prisma.project.update({ where: { id: projectId }, data: { status: "analyzing" } });
  await setJob(jobId, { status: "analyzing", stage: "Listening for big moments", progress: 45 });

  const hud = ultimateHudModel({
    left: parseHudRegion(config.gameplay.hudLeft),
    right: parseHudRegion(config.gameplay.hudRight),
  });
  const signals = await analyzeGameplay(localPath, meta, {
    hud,
    refineFps: config.gameplay.refineFps,
    sceneDetection: config.gameplay.sceneDetection,
    hudOcr: config.gameplay.hudOcr,
  });

  await setJob(jobId, { status: "analyzing", stage: "Finding the best plays", progress: 75 });
  return selectSmashClips(signals, meta.durationSec, {
    minSeconds: config.clips.minSeconds,
    maxSeconds: config.clips.maxSeconds,
    maxSuggestions: config.clips.maxSuggestions,
  });
}

/**
 * GTA 6 analysis: a vision model watches the video, then judges each promising
 * moment up close. Moments it turned down are kept, marked with the reason, so a
 * person can check its taste.
 */
async function analyzeGta6(
  projectId: string,
  jobId: string,
  video: VideoSource,
  meta: VideoMetadata,
  vision: VisionModel,
): Promise<ClipSuggestion[]> {
  await prisma.project.update({ where: { id: projectId }, data: { status: "analyzing" } });
  await setJob(jobId, { status: "analyzing", stage: "Reading the commentary", progress: 30 });

  const transcript = await optionalTranscript(video, meta.durationSec);
  if (transcript) await saveTranscript(projectId, transcript); // reels are captioned from this

  const { recommended, rejected } = await findHighlights(
    vision,
    GTA6,
    { sourcePath: video.localPath, meta, title: video.title, transcript },
    config.highlights,
    (stage, fraction) =>
      setJob(jobId, { status: "analyzing", stage, progress: Math.round(30 + 65 * fraction) }),
  );
  return [...recommended, ...rejected].map(highlightSuggestion);
}

function highlightSuggestion(h: Highlight): ClipSuggestion {
  return {
    start: h.start,
    end: h.end,
    title: h.title.slice(0, 120),
    hook: h.hook.slice(0, 200),
    score: Math.max(1, h.score),
    reason: h.rejected ? h.whatHappens : `${h.whatHappens} ${h.whyEntertaining}`,
    transcriptPreview: "",
    category: h.category,
    rejected: h.rejected,
  };
}

/** The words spoken, if they can be had. Gameplay is worth watching without them. */
async function optionalTranscript(video: VideoSource, durationSec: number): Promise<Transcript | null> {
  try {
    return await resolveTranscript(video, durationSec, getTranscriptionProvider());
  } catch (e) {
    logger.info("continuing without a transcript", { cause: toAppError(e).message });
    return null;
  }
}

/**
 * Kick off a render for one generated clip (non-blocking). The clip row must
 * already be "queued". If the clip is rendering now, it renders again after.
 */
export function startRender(clipId: string): void {
  const current = state.renders.get(clipId);
  if (current) {
    current.again = true;
    return;
  }
  const entry = { again: false };
  state.renders.set(clipId, entry);
  void limitRenders(async () => {
    do {
      entry.again = false;
      await runRender(clipId);
    } while (entry.again);
    // Same tick as the check above, so a request can't fall in between.
    state.renders.delete(clipId);
  }).catch((e) => {
    state.renders.delete(clipId);
    logger.error("render crashed", { clipId, cause: e });
  });
}

async function runRender(clipId: string): Promise<void> {
  const clip = await prisma.generatedClip.findUnique({ where: { id: clipId } });
  if (!clip || clip.status !== "queued") return; // deleted, or already rendered

  // Change the clip's state only while it is still the one being rendered. An
  // edit made meanwhile has re-queued it, and that must not be overwritten.
  const advance = (
    from: "queued" | "rendering",
    data: { status: string; storagePath?: string; error: string | null },
  ) =>
    prisma.generatedClip.updateMany({
      where: {
        id: clipId,
        status: from,
        title: clip.title,
        startSec: clip.startSec,
        endSec: clip.endSec,
        captionStyle: clip.captionStyle,
      },
      data,
    });

  const claimed = await advance("queued", { status: "rendering", error: null });
  if (claimed.count === 0) return; // edited just now; the edit asked for its own render

  const storage = getStorage();

  try {
    const sourceVideo = await prisma.sourceVideo.findUnique({
      where: { projectId: clip.projectId },
    });
    if (!sourceVideo) throw errors.render("The source video is missing. Analyze it again.");

    const localSource = await storage.localPath(sourceVideo.storagePath);
    if (!localSource) throw errors.render("The source video is missing. Analyze it again.");

    const transcriptRow = await prisma.transcript.findUnique({
      where: { projectId: clip.projectId },
    });
    const transcript: Transcript | null = transcriptRow
      ? (JSON.parse(transcriptRow.data) as Transcript)
      : null;

    const style = isCaptionStyle(clip.captionStyle) ? clip.captionStyle : "classic";

    // Render to a temp file, then persist through the storage provider so the
    // pipeline stays storage-agnostic.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-out-"));
    const tmpOut = path.join(tmpDir, randomFilename("mp4"));

    try {
      await renderClip({
        sourcePath: localSource,
        metadata: {
          durationSec: sourceVideo.durationSec,
          width: sourceVideo.width,
          height: sourceVideo.height,
          fps: sourceVideo.fps,
        },
        transcript,
        start: clip.startSec,
        end: clip.endSec,
        title: clip.title,
        captionStyle: style,
        outputPath: tmpOut,
      });

      const dest = clipPath(clip.projectId, clip.id);
      await storage.saveFile(tmpOut, dest);
      const { count } = await advance("rendering", { status: "completed", storagePath: dest, error: null });
      logger.info(count ? "render complete" : "clip was edited during its render", { clipId });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    const appErr = toAppError(e);
    logger.error("render failed", { clipId, code: appErr.code, cause: appErr.cause });
    await advance("rendering", { status: "failed", error: appErr.message }).catch(() => {});
  }
}

const INTERRUPTED = "The server restarted while this video was being processed. Please submit it again.";

/**
 * Settle work that a previous process left unfinished. Jobs live in memory, so
 * anything still marked as running when the server starts will never move again.
 *
 * Renders are short and repeatable, so they resume. An analysis is reported as
 * failed instead: repeating it means downloading from YouTube again, and doing
 * that automatically on every start could loop if the video caused the crash.
 *
 * Assumes one server process per database, as the rest of this module does.
 */
export async function recoverInterruptedJobs(): Promise<{ analyses: number; renders: number }> {
  const live = [...state.analyses];
  const jobs = await prisma.job.findMany({
    where: {
      type: "analyze",
      status: { notIn: ["completed", "failed"] },
      projectId: { notIn: live },
    },
  });
  for (const job of jobs) await failAnalysis(job.projectId, job.id, INTERRUPTED);

  const clips = await prisma.generatedClip.findMany({
    where: { status: { in: ["queued", "rendering"] }, id: { notIn: [...state.renders.keys()] } },
    orderBy: { createdAt: "asc" },
  });
  for (const clip of clips) {
    await prisma.generatedClip.update({ where: { id: clip.id }, data: { status: "queued" } });
    startRender(clip.id);
  }
  if (jobs.length + clips.length > 0) {
    logger.info("recovered interrupted work", { analyses: jobs.length, renders: clips.length });
  }
  return { analyses: jobs.length, renders: clips.length };
}
