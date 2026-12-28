import { promises as fs } from "node:fs";
import path from "node:path";
import { runFfmpeg } from "@/lib/video/ffmpeg";
import { fontFamily, FONTS_DIR } from "@/lib/video/fonts";
import type { VideoMetadata } from "@/types";
import { stamp } from "./time";

/** Several consecutive frames in one image, read left to right, top to bottom. */
export interface Sheet {
  file: string;
  /** Source time of each frame, in reading order. */
  times: number[];
}

export interface SheetOptions {
  start: number;
  end: number;
  /** Seconds between frames. */
  step: number;
  /** Width of one frame in the sheet; height follows the video's shape. */
  frameWidth: number;
  cols: number;
  rows: number;
  timeoutMs?: number;
}

const assTime = (s: number) =>
  `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${(s % 60).toFixed(2).padStart(5, "0")}`;

/** Subtitles that print each frame's source time on it, so the model can cite times. */
function stampSubtitles(times: number[], start: number, step: number, width: number, height: number): string {
  const size = Math.round(height / 8);
  return [
    "[Script Info]",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV",
    `Style: T,${fontFamily("bold")},${size},&H0000FFFF,&H00000000,&H00000000,1,3,2,0,9,2,2,2`,
    "[Events]",
    "Format: Layer, Start, End, Style, Text",
    ...times.map((t) => {
      const at = t - start;
      return `Dialogue: 0,${assTime(Math.max(0, at - step / 2))},${assTime(at + step / 2)},T,${stamp(t)}`;
    }),
  ].join("\n");
}

/** Sample a stretch of video into timestamped contact sheets. */
export async function contactSheets(
  sourcePath: string,
  meta: VideoMetadata,
  dir: string,
  o: SheetOptions,
): Promise<Sheet[]> {
  await fs.mkdir(dir, { recursive: true });
  const width = o.frameWidth & ~1;
  const height = Math.round((width * meta.height) / meta.width / 2) * 2;
  const count = Math.max(1, Math.floor((o.end - o.start) / o.step));
  const times = Array.from({ length: count }, (_, i) => o.start + i * o.step);

  const ass = path.join(dir, "stamps.ass");
  await fs.writeFile(ass, stampSubtitles(times, o.start, o.step, width, height), "utf8");
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
  await runFfmpeg(
    [
      "-y", "-v", "error",
      "-ss", o.start.toFixed(3), "-t", (count * o.step).toFixed(3), "-i", sourcePath,
      "-an",
      "-vf",
      [
        `fps=1/${o.step}:round=near`,
        `scale=${width}:${height}`,
        `subtitles=filename='${esc(ass)}':fontsdir='${esc(FONTS_DIR)}'`,
        `tile=${o.cols}x${o.rows}`,
      ].join(","),
      "-q:v", "4",
      path.join(dir, "sheet-%05d.jpg"),
    ],
    o.timeoutMs,
  );

  const files = (await fs.readdir(dir)).filter((f) => f.startsWith("sheet-")).sort();
  const per = o.cols * o.rows;
  return files
    .map((f, i) => ({ file: path.join(dir, f), times: times.slice(i * per, (i + 1) * per) }))
    .filter((s) => s.times.length > 0);
}
