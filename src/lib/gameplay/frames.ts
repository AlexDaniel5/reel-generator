import { promises as fs } from "node:fs";
import path from "node:path";
import { runFfmpeg } from "@/lib/video/ffmpeg";
import type { HudRegion } from "./types";

/**
 * Sample a single HUD region out of the source video into small PNGs,
 * pre-processed for OCR (cropped to the region, upscaled, grayscale,
 * contrast-boosted). ffmpeg does the cropping/cleanup so OCR only ever sees a
 * tidy image of one percentage number.
 *
 * Two modes, because fully decoding a 30-40 minute 1080p video is far too slow
 * (it blows the subprocess timeout):
 *  - "keyframe": decode ONLY keyframes (`-skip_frame nokey`). ~30x faster than a
 *    full decode and dense enough (a keyframe every few seconds) to spot stock
 *    losses and segment games. Used for the whole-video coarse pass.
 *  - "dense": decode at a fixed fps within a short window. Used only to refine
 *    the handful of seconds around a detected KO.
 *
 * Exact per-frame timestamps come from the `showinfo` filter (parsed from
 * stderr) rather than being assumed from a frame rate, so irregular keyframe
 * spacing is handled correctly.
 */

export interface SampledFrame {
  t: number; // seconds into the source video
  file: string; // absolute path to the PNG crop
}

const UPSCALE = 3; // enlarge the small crop so digits are big enough to OCR

function regionCropFilter(region: HudRegion): string {
  const w = `round(iw*${region.w})`;
  const h = `round(ih*${region.h})`;
  const x = `round(iw*${region.x})`;
  const y = `round(ih*${region.y})`;
  return [
    `crop=${w}:${h}:${x}:${y}`,
    `scale=iw*${UPSCALE}:ih*${UPSCALE}`,
    "format=gray",
    "eq=contrast=1.4",
    "showinfo", // must be last so it logs the frames we actually keep
  ].join(",");
}

export async function sampleRegion(opts: {
  sourcePath: string;
  region: HudRegion;
  mode: "keyframe" | "dense";
  fps?: number; // required for "dense"
  startSec: number;
  endSec: number;
  outDir: string;
  prefix: string;
  timeoutMs?: number;
}): Promise<SampledFrame[]> {
  const { sourcePath, region, mode, startSec, endSec, outDir, prefix, timeoutMs } = opts;
  await fs.mkdir(outDir, { recursive: true });

  const duration = Math.max(0, endSec - startSec);
  if (duration <= 0) return [];

  const pattern = path.join(outDir, `${prefix}-%05d.png`);
  const filter = regionCropFilter(region);

  const args =
    mode === "keyframe"
      ? [
          "-y",
          "-skip_frame",
          "nokey",
          "-ss",
          startSec.toFixed(3),
          "-i",
          sourcePath,
          "-t",
          duration.toFixed(3),
          "-an",
          "-vsync",
          "0",
          "-vf",
          filter,
          pattern,
        ]
      : [
          "-y",
          "-ss",
          startSec.toFixed(3),
          "-i",
          sourcePath,
          "-t",
          duration.toFixed(3),
          "-an",
          "-vf",
          `fps=${opts.fps ?? 4},${filter}`,
          pattern,
        ];

  const { stderr } = await runFfmpeg(args, timeoutMs);

  // showinfo logs one line per kept frame, in order; pair with the PNGs by index.
  const times: number[] = [];
  const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const pts = Number(m[1]);
    // `-ss` before `-i` resets output timestamps toward 0, so add the window start.
    if (Number.isFinite(pts)) times.push(+(startSec + pts).toFixed(3));
  }

  const files = (await fs.readdir(outDir))
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".png"))
    .sort();

  const n = Math.min(files.length, times.length);
  const out: SampledFrame[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ t: times[i]!, file: path.join(outDir, files[i]!) });
  }
  return out;
}
