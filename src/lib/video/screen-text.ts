import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TimeRange } from "@/lib/transcription/types";
import { createLimiter } from "@/lib/jobs/limiter";
import { runFfmpeg } from "./ffmpeg";
import { readNotes, writeNotes } from "./notes";

/** Raise this when the same picture would now give different text. */
const VERSION = "ocr v4";
/** Two read at once: enough to be done before the speech is, on any machine. */
const READERS = 2;
/** Words it is less sure of than this are mostly patterns taken for letters. */
const MIN_CONFIDENCE = 45;

/** A line of text in the picture. Its edges are fractions of the picture's size. */
export interface ScreenLine {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** All text in the picture at one moment. */
export interface ScreenSample {
  at: number;
  lines: ScreenLine[];
}

/** A strip of the picture to read enlarged. All are fractions of its height. */
export interface Strip {
  y0: number;
  y1: number;
  /** The height of a line of the text that is in it. */
  lineHeight: number;
}
/** The height of a line at which the reader makes the fewest mistakes. */
const BEST_LINE_PX = 45;

interface OcrBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface OcrPage {
  blocks:
    | { paragraphs: { lines: { words: { text: string; confidence: number; bbox: OcrBox }[] }[] }[] }[]
    | null;
}
interface OcrWorker {
  setParameters(p: Record<string, string>): Promise<unknown>;
  recognize(
    image: string,
    options: object,
    output: { blocks: boolean },
  ): Promise<{ data: OcrPage }>;
  terminate(): Promise<unknown>;
}

/** One video at a time, or two reels would each start their own readers. */
const inTurn = createLimiter(1);

/**
 * Read the text in the picture every `step` seconds of a stretch of video. Moments
 * are whole multiples of `step`, so reels that overlap share them, and what was read
 * is remembered.
 */
export function readScreen(
  videoPath: string,
  range: TimeRange,
  step: number,
  strip?: Strip,
): Promise<ScreenSample[]> {
  return inTurn(async () => {
    const wanted: number[] = [];
    for (let i = Math.ceil(range.start / step - 1e-6); i * step < range.end; i++) wanted.push(+(i * step).toFixed(3));
    const part = strip ? partOf(strip) : WHOLE;
    const notes = (await readNotes<Record<string, ScreenSample[]>>(videoPath, "screen", VERSION)) ?? {};
    const known = new Map((notes[part.name] ?? []).map((s) => [s.at, s]));
    const missing = wanted.filter((at) => !known.has(at));
    if (missing.length > 0) {
      for (const sample of await readFrames(videoPath, missing, step, part)) known.set(sample.at, sample);
      notes[part.name] = [...known.values()].sort((a, b) => a.at - b.at);
      await writeNotes(videoPath, "screen", VERSION, notes).catch(() => {});
    }
    return wanted.flatMap((at) => known.get(at) ?? []);
  });
}

/** What to look at: which part of the picture's height, and how large. */
interface Part {
  name: string;
  y0: number;
  height: number;
  filter: string;
  /** Settings of the reader. */
  read: Record<string, string>;
}
// A size at which subtitles are easy to read.
const WHOLE: Part = {
  name: "whole",
  y0: 0,
  height: 1,
  filter: "scale='if(gt(iw,ih),1280,720)':-2",
  read: { tessedit_pageseg_mode: "11", thresholding_method: "0" }, // text anywhere, in any order
};
/** In a strip there is nothing but the lines, whose surroundings change from one end to the other. */
const LINES = { tessedit_pageseg_mode: "6", thresholding_method: "2" };

function partOf({ y0, y1, lineHeight }: Strip): Part {
  // Rounded, so that reels of the same video get the same strip.
  const top = Math.max(0, Math.floor(y0 * 50) / 50);
  const height = +(Math.min(1, Math.ceil(y1 * 50) / 50) - top).toFixed(2);
  const picture = Math.min(1800, Math.max(500, Math.round(BEST_LINE_PX / lineHeight / 100) * 100));
  return {
    name: `${top}+${height}@${picture}`,
    y0: top,
    height,
    filter: `crop=iw:ih*${height}:0:ih*${top},scale=-2:${2 * Math.round((picture * height) / 2)}`,
    read: LINES,
  };
}

/** Arguments for the first frame at or after each moment from `first` to `last`, filtered. */
export function momentsOf(videoPath: string, first: number, last: number, step: number, filter: string): string[] {
  return [
    "-ss", first.toFixed(3), "-t", (last - first + step).toFixed(3), "-i", videoPath, "-an", "-sn",
    "-vf", `select='gte(t,selected_n*${step})',${filter}`, "-fps_mode", "passthrough",
  ];
}

async function readFrames(
  videoPath: string,
  moments: number[],
  step: number,
  part: Part,
): Promise<ScreenSample[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-screen-"));
  const first = moments[0]!;
  const last = moments[moments.length - 1]!;
  const workers: OcrWorker[] = [];
  try {
    await runFfmpeg([
      "-v", "error", ...momentsOf(videoPath, first, last, step, part.filter),
      "-q:v", "2", path.join(dir, "%05d.jpg"),
    ]);
    const frames = (await fs.readdir(dir)).sort();
    const { createWorker } = (await import("tesseract.js")) as unknown as {
      createWorker: (lang: string) => Promise<OcrWorker>;
    };
    const queue = frames
      .map((file, i) => ({ file: path.join(dir, file), at: +(first + i * step).toFixed(3) }))
      .filter((f) => moments.includes(f.at));
    const samples: ScreenSample[] = [];
    await Promise.all(
      Array.from({ length: Math.min(READERS, queue.length) }, async () => {
        const worker = await createWorker("eng");
        workers.push(worker);
        await worker.setParameters({
          ...part.read,
          user_defined_dpi: "230", // else it prints its own guess for every frame,
          debug_file: "/dev/null", // and its thoughts about each one
        });
        for (let next = queue.shift(); next; next = queue.shift()) {
          const size = await jpegSize(next.file);
          const { data } = await worker.recognize(next.file, {}, { blocks: true });
          samples.push({ at: next.at, lines: linesOf(data, size, part) });
        }
      }),
    );
    return samples;
  } finally {
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

interface OcrWord {
  text: string;
  bbox: OcrBox;
}

function linesOf(page: OcrPage, size: { width: number; height: number }, part: Part): ScreenLine[] {
  const share = (v: number) => +(v / size.width).toFixed(4);
  const down = (v: number) => +(part.y0 + (v / size.height) * part.height).toFixed(4);
  return (page.blocks ?? [])
    .flatMap((b) => b.paragraphs.flatMap((p) => p.lines))
    .flatMap((line) =>
      apartFromSpecks(line.words.filter((w) => w.confidence >= MIN_CONFIDENCE && /[\p{L}\p{N}]/u.test(w.text))),
    )
    .map((words) => ({
      text: words.map((w) => w.text).join(" "),
      x0: share(Math.min(...words.map((w) => w.bbox.x0))),
      y0: down(Math.min(...words.map((w) => w.bbox.y0))),
      x1: share(Math.max(...words.map((w) => w.bbox.x1))),
      y1: down(Math.max(...words.map((w) => w.bbox.y1))),
    }));
}

/**
 * Things in the background that look like letters end up in the line beside them. The
 * words of a line are about as high as each other, and close together.
 */
export function apartFromSpecks<T extends OcrWord>(line: T[]): T[][] {
  const heightOf = (w: OcrWord) => w.bbox.y1 - w.bbox.y0;
  // Most letters are in the longest words, and those are hardly ever imagined.
  const byLength = [...line].sort((a, b) => b.text.length - a.text.length);
  const height = byLength[0] ? heightOf(byLength[0]) : 0;
  const out: T[][] = [];
  for (const word of [...line].sort((a, b) => a.bbox.x0 - b.bbox.x0)) {
    if (heightOf(word) > 1.5 * height) continue;
    const last = out[out.length - 1];
    if (last && word.bbox.x0 - last[last.length - 1]!.bbox.x1 <= height) last.push(word);
    else out.push([word]);
  }
  return out;
}

/** Read a JPEG's size from its header. */
async function jpegSize(file: string): Promise<{ width: number; height: number }> {
  const data = await fs.readFile(file);
  for (let i = 2; i + 9 < data.length; ) {
    const marker = data[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
    }
    i += 2 + data.readUInt16BE(i + 2);
  }
  throw new Error("not a JPEG");
}
