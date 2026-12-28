import { promises as fs } from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import type { TimeRange } from "@/lib/transcription/types";
import type { VideoMetadata } from "@/types";
import type { Cover, SeenCaptions } from "./cover";
import { runFfmpeg } from "./ffmpeg";
import { removeCaptions, type Sighting, type Span } from "./restore";
import { union } from "./source-captions";

/** How to put a picture without its captions together. */
export interface Patch {
  /** Input arguments for ffmpeg, or none. */
  input: string[];
  /** Filters for the picture itself. */
  before: string[];
  /** Where in the picture the input goes, in pixels. */
  at: { x: number; y: number };
  /** Captions that couldn't be taken out, and are to be covered instead. */
  covers: Cover[];
}

/** So much is worked on at once, which is some 20 seconds. It is what this needs of memory. */
const PART_BYTES = 80_000_000;
/** More than this is too much to put aside. */
const MAX_BYTES = 1_500_000_000;

/**
 * Take the captions out of a stretch of video as well as that can be done. The part of the
 * picture that they are in is written to a file in `dir`, for ffmpeg to lay over the original.
 * That is before it is scaled, which would blur the letters into what is beside them.
 */
export async function patchCaptions(
  sourcePath: string,
  video: VideoMetadata,
  { start, end }: TimeRange,
  captions: SeenCaptions,
  dir: string,
): Promise<Patch> {
  const covers = captions.covers.filter((c) => c.end > start && c.start < end);
  const covered = { input: [], before: [], at: { x: 0, y: 0 }, covers };
  if (covers.length === 0) return covered;

  const line = captions.lineHeight * video.height;
  const whole = union(covers);
  // Some of what is around them is needed as well. Colour has half the resolution, so
  // everything is even.
  const even = (v: number, most: number) => 2 * Math.floor(Math.min(most, Math.max(0, v)) / 2);
  const x = even(whole.x0 * video.width - 1.5 * line, video.width);
  const y = even(whole.y0 * video.height - 1.2 * line, video.height);
  const w = even(whole.x1 * video.width + 1.5 * line, video.width) - x;
  const h = even(whole.y1 * video.height + 1.2 * line, video.height) - y;
  const fps = video.fps >= 1 && video.fps <= 120 ? +video.fps.toFixed(3) : 30;
  const frameBytes = w * h * 1.5;
  if (w < 16 || h < 16 || frameBytes * fps * (end - start) > MAX_BYTES) return covered;

  // Frame n has to be the same in both, also if the source's come at irregular times.
  const before = [`fps=${fps}:start_time=0`, "format=yuv420p"];
  const file = path.join(dir, "without-captions.yuv");
  try {
    await runFfmpeg([
      "-v",
      "error",
      "-y",
      "-ss",
      start.toFixed(3),
      "-t",
      (end - start).toFixed(3),
      "-i",
      sourcePath,
      "-an",
      "-sn",
      "-vf",
      [...before, `crop=${w}:${h}:${x}:${y}`].join(","),
      "-f",
      "rawvideo",
      file,
    ]);
    const seen = captions.seen
      .filter((s) => s.at >= start && s.at < end)
      .map((s) => ({
        at: s.at,
        frame: Math.round((s.at - start) * fps),
        x0: s.box.x0 * video.width - x,
        x1: s.box.x1 * video.width - x,
        y0: s.box.y0 * video.height - y,
        y1: s.box.y1 * video.height - y,
      }));

    const gone: Span[] = [];
    const strip = await fs.open(file, "r+");
    try {
      const frames = Math.floor((await strip.stat()).size / frameBytes);
      for (const part of partsOf(frames, seen, Math.floor(PART_BYTES / frameBytes))) {
        const data = new Uint8Array((part.to - part.from) * frameBytes);
        await strip.read(data, 0, data.length, part.from * frameBytes);
        const spans = await removeCaptions({ width: w, height: h, data }, part.seen, line);
        if (spans.length === 0) continue;
        await strip.write(data, 0, data.length, part.from * frameBytes);
        gone.push(...spans.map((s) => ({ from: part.from + s.from, to: part.from + s.to })));
      }
    } finally {
      await strip.close();
    }
    if (gone.length === 0) return covered;

    // Whatever was seen but not found again still has to be covered.
    const left = seen.filter((s) => !gone.some((g) => s.frame >= g.from && s.frame < g.to));
    logger.info("took the captions out of the picture", { captions: gone.length, covered: left.length });
    return {
      input: ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-video_size", `${w}x${h}`, "-framerate", String(fps), "-i", file],
      before,
      at: { x, y },
      covers: left.flatMap((s) => {
        const cover = covers.find((c) => c.start <= s.at && c.end > s.at);
        if (!cover) return [];
        // From the end of the one before until the beginning of the next.
        const from = Math.max(0, ...gone.filter((g) => g.to <= s.frame).map((g) => g.to));
        const to = Math.min(Infinity, ...gone.filter((g) => g.from > s.frame).map((g) => g.from));
        return [
          {
            ...cover,
            start: Math.max(cover.start, start + from / fps, s.at - captions.step),
            end: Math.min(cover.end, start + to / fps, s.at + captions.step),
          },
        ];
      }),
    };
  } catch (e) {
    logger.warn("could not take the captions out; covering them", { cause: e });
    return covered;
  }
}

/**
 * Divide a strip into parts of at most `most` frames, where that can be. A caption that is cut
 * in two has to be known in both, so that is done at a moment it was seen at.
 */
export function partsOf<S extends Sighting>(
  frames: number,
  seen: S[],
  most: number,
): (Span & { seen: Sighting[] })[] {
  const parts: (Span & { seen: Sighting[] })[] = [];
  for (let from = 0; from < frames; ) {
    const cut = seen.filter((s) => s.frame > from + most / 2 && s.frame <= from + most).at(-1)?.frame;
    const to = from + most >= frames ? frames : (cut ?? from + most);
    parts.push({
      from,
      to,
      seen: seen
        .filter((s) => s.frame >= from && (s.frame < to || s.frame === cut))
        .map((s) => ({ ...s, frame: Math.min(s.frame, to - 1) - from })),
    });
    from = to;
  }
  return parts;
}
