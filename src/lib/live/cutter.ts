import { promises as fs, createWriteStream } from "node:fs";
import path from "node:path";
import { runFfmpeg } from "@/lib/video/ffmpeg";
import type { BufferedSegment } from "./types";

export interface CutResult {
  videoFile: string;
  thumbFile: string;
  durationSec: number;
  /** Content time actually covered (may be clipped by buffer availability). */
  start: number;
  end: number;
}

/**
 * Cut [start, end] (content ms) out of buffered HLS segments.
 *
 * Segments are byte-concatenated (valid for MPEG-TS from one rendition), then
 * trimmed with one accurate re-encode: stream-copy cuts would snap to the 2s
 * keyframe grid, which is exactly the "starts mid-word" problem we're avoiding.
 */
export async function cutClip(
  segments: BufferedSegment[],
  start: number,
  end: number,
  peakAt: number,
  workDir: string,
  baseName: string,
): Promise<CutResult> {
  if (!segments.length) throw new Error("no buffered segments cover the clip");
  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  const s = Math.max(start, first.start);
  const e = Math.min(end, last.start + last.durationMs);
  if (e - s < 3_000) throw new Error("buffered footage too short for the clip");

  await fs.mkdir(workDir, { recursive: true });
  const joined = path.join(workDir, `${baseName}.src.ts`);
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(joined);
    out.on("error", reject);
    (async () => {
      for (const seg of segments) {
        const buf = await fs.readFile(seg.file);
        if (!out.write(buf)) await new Promise<void>((r) => out.once("drain", () => r()));
      }
      out.end(() => resolve());
    })().catch(reject);
  });

  const videoFile = path.join(workDir, `${baseName}.mp4`);
  const thumbFile = path.join(workDir, `${baseName}.jpg`);
  const offset = (s - first.start) / 1000;
  const dur = (e - s) / 1000;
  try {
    await runFfmpeg(
      [
        "-y",
        "-v",
        "error",
        "-ss",
        offset.toFixed(3),
        "-i",
        joined,
        "-t",
        dur.toFixed(3),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "21",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        // Short fades so the cut in/out isn't jarring.
        "-af",
        `afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0, dur - 0.4).toFixed(2)}:d=0.4`,
        "-movflags",
        "+faststart",
        videoFile,
      ],
      5 * 60_000,
    );
    const thumbAt = Math.min(Math.max(0, (peakAt - s) / 1000), Math.max(0, dur - 0.5));
    await runFfmpeg(
      ["-y", "-v", "error", "-ss", thumbAt.toFixed(2), "-i", videoFile, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", thumbFile],
      60_000,
    ).catch(() => undefined);
  } finally {
    await fs.rm(joined, { force: true }).catch(() => {});
  }
  return { videoFile, thumbFile, durationSec: dur, start: s, end: e };
}
