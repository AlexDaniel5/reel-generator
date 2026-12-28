import { runFfmpeg, runFfprobe } from "@/lib/video/ffmpeg";
import type { TimeRange } from "./types";

/** How far from the ideal cut to look for a silence, so no word is split. */
const CUT_SEARCH_SEC = 60;

/**
 * Where to divide audio into pieces of at most `maxSec`, cutting in the middle
 * of the last silence before each limit when there is one.
 */
export function planChunks(durationSec: number, silences: TimeRange[], maxSec: number): TimeRange[] {
  const chunks: TimeRange[] = [];
  let start = 0;
  while (durationSec - start > maxSec) {
    const limit = start + maxSec;
    const earliest = limit - Math.min(CUT_SEARCH_SEC, maxSec / 2);
    const cuts = silences.map((s) => (s.start + s.end) / 2).filter((t) => t > earliest && t <= limit);
    const cut = cuts.length > 0 ? Math.max(...cuts) : limit;
    chunks.push({ start, end: cut });
    start = cut;
  }
  chunks.push({ start, end: durationSec });
  return chunks;
}

/** Read `silencedetect` results from ffmpeg's log. */
function parseSilences(log: string): TimeRange[] {
  const out: TimeRange[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    if (m[1] === "start") start = Number(m[2]);
    else if (start !== null) {
      out.push({ start, end: Number(m[2]) });
      start = null;
    }
  }
  return out;
}

export async function hasAudio(mediaPath: string): Promise<boolean> {
  const { stdout } = await runFfprobe([
    "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", mediaPath,
  ]);
  return stdout.trim().length > 0;
}

/**
 * Write a stretch of a video's sound to `outPath` as 16 kHz mono, and report
 * where it is silent. Time 0 in the file is exactly `range.start` in the video:
 * if the sound starts late or has gaps, they are filled with silence rather than
 * closed up, which would make every later word early.
 */
export async function extractAudio(
  mediaPath: string,
  range: TimeRange,
  outPath: string,
  encoding: string[] = [],
): Promise<TimeRange[]> {
  const { stderr } = await runFfmpeg([
    "-y", "-ss", range.start.toFixed(3), "-t", (range.end - range.start).toFixed(3), "-i", mediaPath,
    "-vn", "-af", "aresample=async=1:first_pts=0,silencedetect=noise=-35dB:d=0.4",
    "-ac", "1", "-ar", "16000", ...encoding, outPath,
  ]);
  return parseSilences(stderr);
}

/** Copy one piece out of a file made by `extractAudio`. */
export async function cutAudio(
  audioPath: string,
  piece: TimeRange,
  outPath: string,
  encoding: string[] = [],
): Promise<void> {
  await runFfmpeg([
    "-y", "-ss", piece.start.toFixed(3), "-t", (piece.end - piece.start).toFixed(3), "-i", audioPath,
    ...encoding, outPath,
  ]);
}
