import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TimeRange } from "@/lib/transcription/types";
import type { TranscriptWord } from "@/types";
import { runFfmpeg } from "./ffmpeg";
import { momentsOf, readScreen } from "./screen-text";
import { findSourceCaptions, heightOf, median, union, type Box, type SourceCaptions } from "./source-captions";

/*
 * Hiding captions that are part of the picture, so that others can be shown. One
 * that stays visible beside ours is worse than a strip that is hidden for nothing,
 * so where it isn't certain that there is none, the strip is hidden.
 */

/** A part of the picture to hide, and when (seconds of the video). Edges are fractions. */
export interface Cover extends Box, TimeRange {}

/** All there is to know about captions that have to go. */
export interface SeenCaptions {
  /** Where there was text at some moments, as fractions of the picture. */
  seen: { at: number; box: Box }[];
  /** The time between two of those moments. */
  step: number;
  /** The height of a line of the text, as a fraction as well. */
  lineHeight: number;
  /** What hides them all, if they can't be taken out any better. */
  covers: Cover[];
}

/** How far to go beyond the text on each side, in heights of a line. */
export interface Margins {
  above: number;
  below: number;
  beside: number;
}
/** Enough for outlines and shadows. */
const WITHOUT_PLATE: Margins = { above: 0.35, below: 0.35, beside: 0.5 };

/** With no caption seen for this long, there is none. For less, it may have been missed. */
const SURELY_NONE_SEC = 3;

/** Find where and when there are captions in a clip, looking closely at the strip they are in. */
export async function coverCaptions(
  videoPath: string,
  clip: TimeRange,
  /** Where to look for them: at the moments this begins with. */
  looked: TimeRange,
  found: SourceCaptions,
  words: TranscriptWord[],
  step: number,
): Promise<SeenCaptions> {
  const { top, bottom } = extent(found);
  const { lineHeight } = found;
  const strip = { y0: top - 1.5 * lineHeight, y1: bottom + 1.5 * lineHeight, lineHeight };
  const closer = findSourceCaptions(await readScreen(videoPath, looked, step, strip), words, step);
  const read = new Set(closer?.seen.map((s) => s.at));
  const captions: SourceCaptions = closer
    ? { ...closer, seen: [...closer.seen, ...found.seen.filter((s) => !read.has(s.at))].sort((a, b) => a.at - b.at) }
    : found;
  const boxes = textBoxes(captions);
  return {
    seen: captions.seen.map((s, i) => ({ at: s.at, box: boxes[i]! })),
    step,
    lineHeight: captions.lineHeight,
    covers: covers(captions, step, clip, await marginsOf(videoPath, captions, step)),
  };
}

const quantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.round(q * (values.length - 1))]!;

/** The highest and lowest the text gets, but for smudges that were read as part of a line. */
const extent = ({ seen }: SourceCaptions) => ({
  top: quantile(seen.map((s) => s.box.y0), 0.1),
  bottom: quantile(seen.map((s) => s.box.y1), 0.9),
});

/**
 * Where each caption's text really is. Not every line has letters that reach all the
 * way up or down, and the reader leaves out a word at either end now and then.
 */
export function textBoxes(captions: SourceCaptions): Box[] {
  const { seen, lineHeight } = captions;
  const { top, bottom } = extent(captions);
  const near = (value: number, all: number[]) => all.filter((v) => Math.abs(v - value) <= 0.6 * lineHeight);
  const tops = seen.map((s) => Math.max(top, s.box.y0));
  const bottoms = seen.map((s) => Math.min(bottom, s.box.y1));
  const centre = median(seen.map((s) => (s.box.x0 + s.box.x1) / 2));
  const centred = seen.filter((s) => Math.abs((s.box.x0 + s.box.x1) / 2 - centre) < 0.012).length >= 0.6 * seen.length;
  return seen.map(({ box }, i) => {
    const half = Math.max(centre - box.x0, box.x1 - centre);
    return {
      x0: centred ? centre - half : box.x0,
      x1: centred ? centre + half : box.x1,
      y0: Math.min(...near(tops[i]!, tops)),
      y1: Math.max(...near(bottoms[i]!, bottoms)),
    };
  });
}

/**
 * The parts of the picture that hide its captions, as small as possible and only
 * while they may show. `step` is the time between the moments that were looked at.
 */
export function covers(captions: SourceCaptions, step: number, clip: TimeRange, margins = WITHOUT_PLATE): Cover[] {
  const { seen, lineHeight } = captions;
  const padded = (b: Box): Box => ({
    // To steps of a fiftieth, or a new strip would start for every pixel of difference.
    x0: Math.max(0, Math.floor((b.x0 - margins.beside * lineHeight) * 50) / 50),
    x1: Math.min(1, Math.ceil((b.x1 + margins.beside * lineHeight) * 50) / 50),
    y0: Math.max(0, b.y0 - margins.above * lineHeight),
    y1: Math.min(1, b.y1 + margins.below * lineHeight),
  });
  const boxes = textBoxes(captions).map(padded);
  const widest = union(boxes);

  const out: Cover[] = [];
  const add = (start: number, end: number, box: Box) => {
    if (end <= start) return;
    const last = out[out.length - 1];
    const same = last && last.x0 === box.x0 && last.x1 === box.x1 && Math.abs(last.y0 - box.y0) < 0.01 && Math.abs(last.y1 - box.y1) < 0.01;
    if (same && start <= last.end) last.end = end;
    else out.push({ start, end, ...box });
  };
  /** From one sighting to the next: `a` and `b` are what is seen there, if anything. */
  const between = (from: number, a: Box | undefined, to: number, b: Box | undefined) => {
    // Either of the two may be showing.
    if (a && b && to - from <= 1.5 * step) return add(from, to, union([a, b]));
    const missed = to - from <= SURELY_NONE_SEC;
    const [left, right] = [a ? Math.min(to, from + step) : from, b ? Math.max(from, to - step) : to];
    if (a) add(from, left, missed ? union([a, widest]) : a);
    if (missed) add(left, right, widest);
    if (b) add(Math.max(left, right), to, missed ? union([b, widest]) : b);
  };
  between(clip.start, undefined, seen[0]!.at, boxes[0]);
  seen.forEach((s, i) => {
    const next = seen[i + 1];
    between(s.at, boxes[i], next?.at ?? Math.max(clip.end, s.at), next ? boxes[i + 1] : undefined);
  });
  return out;
}

/** The size at which edges are looked for. */
const WIDTH = 1280;

/**
 * Captions often stand on a plate. Hiding only a part of it would leave a dark bar,
 * so find its edges: straight lines, as long as the text, just outside of it.
 */
async function marginsOf(videoPath: string, captions: SourceCaptions, step: number): Promise<Margins> {
  const { seen, lineHeight } = captions;
  const first = seen[0]!.at;
  const last = seen[seen.length - 1]!.at;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-plate-"));
  try {
    const raw = path.join(dir, "frames.gray");
    const probe = await runFfmpeg([
      "-v", "info", ...momentsOf(videoPath, first, last, step, `scale=${WIDTH}:-2,format=gray,showinfo=checksum=0`),
      "-f", "rawvideo", raw,
    ]);
    const height = Number(/ s:1280x(\d+) /.exec(probe.stderr)?.[1]);
    const pixels = await fs.readFile(raw);
    const boxes = textBoxes(captions);
    const frames = seen.flatMap((s, i) => {
      const from = Math.round((s.at - first) / step) * WIDTH * height;
      const frame = pixels.subarray(from, from + WIDTH * height);
      return frame.length === WIDTH * height ? [{ frame, box: boxes[i]! }] : [];
    });
    return marginsIn(frames, WIDTH, height, lineHeight * height);
  } catch {
    return WITHOUT_PLATE;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** The margins that take in the plates in these grey pictures. `line`: a line's height in pixels. */
export function marginsIn(
  frames: { frame: Uint8Array; box: Box }[],
  width: number,
  height: number,
  line: number,
): Margins {
  const found: Record<keyof Margins, number[]> = { above: [], below: [], beside: [] };
  for (const { frame, box } of frames) {
    const x0 = Math.round(box.x0 * width);
    const x1 = Math.round(box.x1 * width);
    const y0 = Math.round(box.y0 * height);
    const y1 = Math.round(box.y1 * height);
    const at = (x: number, y: number) => frame[y * width + x];
    const across = (y: (d: number) => number) => (d: number, k: number) => at(x0 + k, y(d));
    const down = (x: (d: number) => number) => (d: number, k: number) => at(x(d), y0 + k);
    const push = (side: keyof Margins, edge: number | null) => edge !== null && found[side].push(edge / line);
    push("above", edgeOf(across((d) => y0 - d), x1 - x0, 1.3 * line));
    push("below", edgeOf(across((d) => y1 + d), x1 - x0, 1.3 * line));
    push("beside", edgeOf(down((d) => x0 - d), y1 - y0, 1.3 * line));
    push("beside", edgeOf(down((d) => x1 + d), y1 - y0, 1.3 * line));
  }
  // An edge in a few of the pictures belongs to something behind the text.
  const margin = (side: keyof Margins, looks: number) =>
    found[side].length >= 0.4 * looks
      ? Math.max(WITHOUT_PLATE[side], quantile(found[side], 0.9) + 0.15)
      : WITHOUT_PLATE[side];
  return {
    above: margin("above", frames.length),
    below: margin("below", frames.length),
    beside: margin("beside", 2 * frames.length),
  };
}

/** The distance at which brightness jumps the same way along (nearly) a whole line. */
function edgeOf(
  pixel: (distance: number, along: number) => number | undefined,
  length: number,
  farthest: number,
): number | null {
  let best: { distance: number; jump: number } | null = null;
  for (let d = 0; d <= farthest; d++) {
    let sum = 0;
    let up = 0;
    let down = 0;
    for (let k = 0; k < length; k++) {
      const jump = (pixel(d + 2, k) ?? 0) - (pixel(d, k) ?? 0);
      if (pixel(d + 2, k) === undefined) return best?.distance ?? null; // the picture ends
      sum += jump;
      if (jump > 4) up++;
      else if (jump < -4) down++;
    }
    const jump = Math.abs(sum / length);
    if (jump >= 10 && Math.max(up, down) >= 0.8 * length && jump > (best?.jump ?? 0)) best = { distance: d + 2, jump };
  }
  return best?.distance ?? null;
}
