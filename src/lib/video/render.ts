import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomFilename } from "@/utils/fs";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import type { CaptionLook, CaptionStyle, Transcript, VideoMetadata } from "@/types";
import { config } from "@/lib/config";
import { runFfmpeg } from "./ffmpeg";
import { FONTS_DIR } from "./fonts";
import {
  blurTextPlan,
  computeBlurLayout,
  computeFitLayout,
  cropTextPlan,
  fitTextPlan,
  getFramingStrategy,
  TARGET_HEIGHT,
  TARGET_WIDTH,
} from "./framing";
import { buildCaptionCues } from "./caption-cues";
import { captionFits, renderAss } from "./captions";
import type { Cover, SeenCaptions } from "./cover";
import { patchCaptions } from "./patch";

export interface RenderClipParams {
  sourcePath: string; // absolute local path to the source video
  metadata: VideoMetadata;
  /** The words to subtitle, timed on the source video's clock (see prepareSubtitles). */
  transcript: Transcript | null;
  /** Captions in the picture itself that have to go, on the same clock. */
  cover?: SeenCaptions | null;
  start: number;
  end: number;
  title: string;
  captionStyle: CaptionStyle;
  /** Adjustments to that style. */
  look?: CaptionLook;
  /** Half size and quick to encode, to preview the result. */
  draft?: boolean;
  outputPath: string; // absolute local path to write the mp4
}

/** Too short to be heard as a fade. */
const FADE_SEC = 0.03;

/** Fill parts of the picture in from what surrounds them, while a caption is there. */
function coverFilters(covers: Cover[], video: VideoMetadata, start: number): string[] {
  return covers.flatMap((c) => {
    // The filter needs a pixel of picture on every side.
    const x = Math.max(1, Math.floor(c.x0 * video.width));
    const y = Math.max(1, Math.floor(c.y0 * video.height));
    const w = Math.min(video.width - 1, Math.ceil(c.x1 * video.width)) - x;
    const h = Math.min(video.height - 1, Math.ceil(c.y1 * video.height)) - y;
    if (w <= 0 || h <= 0) return [];
    const [from, to] = [c.start - start, c.end - start].map((t) => t.toFixed(3));
    return `delogo=x=${x}:y=${y}:w=${w}:h=${h}:enable='gte(t,${from})*lt(t,${to})'`;
  });
}

/**
 * The middle of the picture over a blurred copy of itself that fills the frame.
 * The copy is blurred while it is small, which looks the same and costs little.
 */
function blurFraming(video: VideoMetadata, segment: { start: number; end: number }): string[] {
  const { crop, y, height } = computeBlurLayout(video);
  const picture = [
    `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
    `scale=${TARGET_WIDTH}:${height}:flags=lanczos`,
  ];
  if (height === TARGET_HEIGHT) return picture;
  const back = getFramingStrategy().getCrop(video, segment);
  const backdrop = [
    `crop=${back.width}:${back.height}:${back.x}:${back.y}`,
    `scale=${TARGET_WIDTH / 4}:${TARGET_HEIGHT / 4}`,
    "gblur=sigma=6",
    `scale=${TARGET_WIDTH}:${TARGET_HEIGHT}:flags=bicubic`,
  ];
  return [
    `split[wide][near];[wide]${[...backdrop, "setsar=1"].join(",")}[backdrop];` +
      `[near]${[...picture, "setsar=1"].join(",")}[middle];[backdrop][middle]overlay=0:${y}`,
  ];
}

/** Escape a filesystem path for safe use inside an ffmpeg filtergraph value. */
function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

const brightness = new Map<string, Promise<"light" | "dark">>();

/** Whether text on this ffmpeg colour has to be dark or light, by ffmpeg's own reading of it. */
function bandBrightness(color: string): Promise<"light" | "dark"> {
  const known = brightness.get(color);
  if (known) return known;
  const measured = runFfmpeg([
    "-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=16x16,format=yuv420p`,
    "-frames:v", "1", "-vf", "signalstats,metadata=print:file=-", "-f", "null", "-",
  ]).then(({ stdout }) => {
    const luma = Number(/signalstats\.YAVG=([\d.]+)/.exec(stdout)?.[1] ?? 235);
    return luma > 126 ? ("light" as const) : ("dark" as const); // video luma runs from 16 to 235
  });
  brightness.set(color, measured);
  return measured;
}

/**
 * Render one vertical 9:16 clip: trim → center-crop/reframe → burn captions and
 * hook/title → encode H.264/AAC. The pipeline is a single ffmpeg invocation and
 * is intentionally self-contained so it can move to a background worker later.
 */
export async function renderClip(params: RenderClipParams): Promise<void> {
  const { sourcePath, metadata, transcript, start, end, title, captionStyle, outputPath } = params;
  const { look = {}, draft = false } = params;

  // --- validate timestamps ---
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw errors.invalidTimestamps();
  }
  if (start < 0) throw errors.invalidTimestamps("Start time cannot be negative.");
  if (metadata.durationSec > 0 && start >= metadata.durationSec) {
    throw errors.invalidTimestamps("Start time is beyond the end of the video.");
  }
  const clampedEnd =
    metadata.durationSec > 0 ? Math.min(end, metadata.durationSec) : end;
  const duration = clampedEnd - start;
  if (duration <= 0) throw errors.invalidTimestamps();

  const cues =
    transcript && captionStyle !== "none"
      ? buildCaptionCues(transcript, start, clampedEnd, { fits: captionFits(captionStyle, look) })
      : [];
  const position = look.position ?? "bottom";
  const text = { style: captionStyle, look, title, clipDurationSec: duration };

  // --- framing: "blur" (sides cut off, blurred copy above and below), "crop"
  // (zoom until it fills the frame) or "fit" (letterbox on a solid background) ---
  let ass: string;
  let framing: string[];
  if (config.render.framing === "blur") {
    ass = renderAss(cues, { ...text, plan: blurTextPlan(position), band: null });
    framing = blurFraming(metadata, { start, end: clampedEnd });
  } else if (config.render.framing === "crop") {
    const crop = getFramingStrategy().getCrop(metadata, { start, end: clampedEnd });
    ass = renderAss(cues, { ...text, plan: cropTextPlan(position), band: null });
    framing = [
      `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
      `scale=${crop.targetWidth}:${crop.targetHeight}:flags=lanczos`,
    ];
  } else {
    const fit = computeFitLayout(metadata);
    const { bandColor } = config.render;
    ass = renderAss(cues, {
      ...text,
      plan: fitTextPlan(fit, position),
      band: await bandBrightness(bandColor),
    });
    framing = [
      `scale=${fit.videoWidth}:${fit.videoHeight}:flags=lanczos`,
      // Place the scaled video on a solid canvas, centered.
      `pad=${fit.targetWidth}:${fit.targetHeight}:${fit.x}:${fit.y}:color=${bandColor}`,
    ];
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-"));
  const assPath = path.join(tmpDir, randomFilename("ass"));
  await fs.writeFile(assPath, ass, "utf8");
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  try {
    const patch = params.cover
      ? await patchCaptions(sourcePath, metadata, { start, end: clampedEnd }, params.cover, tmpDir)
      : null;
    const finish = [
      ...(patch ? coverFilters(patch.covers, metadata, start) : []),
      ...framing,
      "setsar=1",
      `subtitles=filename='${escapeFilterPath(assPath)}':fontsdir='${escapeFilterPath(FONTS_DIR)}'`,
      // A draft is the finished frame made smaller, so it can't look different.
      ...(draft ? ["scale=540:-2"] : []),
      "format=yuv420p",
    ].join(",");
    const graph = patch?.input.length
      ? `[0:v]${patch.before.join(",")}[picture];` +
        `[picture][1:v]overlay=${patch.at.x}:${patch.at.y}:eof_action=pass,${finish}[out]`
      : `[0:v]${finish}[out]`;

    logger.info("rendering clip", { start, end: clampedEnd, captionStyle, outputPath });
    await runFfmpeg([
      "-y",
      "-ss",
      start.toFixed(3),
      "-i",
      sourcePath,
      ...(patch?.input ?? []),
      "-t",
      duration.toFixed(3),
      "-filter_complex",
      graph,
      "-map",
      "[out]",
      "-map",
      "0:a:0?",
      // Sound that starts or stops in the middle of a wave clicks.
      "-af",
      `afade=t=in:d=${FADE_SEC},afade=t=out:st=${Math.max(0, duration - FADE_SEC).toFixed(3)}:d=${FADE_SEC}`,
    "-sn", // a subtitle track in the source would let players show a second set
    "-c:v",
    "libx264",
    "-preset",
    draft ? "ultrafast" : "veryfast",
    "-crf",
    draft ? "26" : "20",
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "44100",
    "-movflags",
    "+faststart",
    outputPath,
    ]);
  } catch (e) {
    throw errors.render("Rendering the clip failed.", e);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  // Sanity-check the output exists and is non-empty.
  const stat = await fs.stat(outputPath).catch(() => null);
  if (!stat || stat.size === 0) {
    throw errors.render("Rendering produced an empty file.");
  }
}
