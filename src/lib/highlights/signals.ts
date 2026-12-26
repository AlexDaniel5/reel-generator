import { spawn } from "node:child_process";
import { decodePcm, framesFromPcm, secondsFromFrames, type AudioFrame } from "@/lib/live/audio";
import { logger } from "@/lib/logger";
import { FFMPEG_ENV, FFMPEG_PATH } from "@/lib/video/ffmpeg";
import type { Candidate } from "./types";

/**
 * Cheap measurements of the whole video. They do two jobs, both minor: point the
 * model at a few spots the survey might have skipped, and find quiet instants to
 * cut on. They never say that something is a highlight and never touch a score.
 */
export interface Signals {
  /** 50ms loudness frames; `t` in milliseconds from the start of the video. */
  audio: AudioFrame[];
  /** Loudness per second, dB. */
  loudness: number[];
  /** Picture change per second, 0-255. */
  motion: number[];
}

const MW = 64;
const MH = 36;
const MFPS = 2;

export async function measureSignals(sourcePath: string, durationSec: number): Promise<Signals> {
  const timeoutMs = Math.max(120_000, Math.ceil(durationSec * 400));
  const [audio, motion] = await Promise.all([
    decodePcm(sourcePath, timeoutMs)
      .then((pcm) => framesFromPcm(pcm, 0))
      .catch((e): AudioFrame[] => {
        logger.warn("no usable audio track", { cause: e });
        return [];
      }),
    motionPerSecond(sourcePath, timeoutMs).catch((e): number[] => {
      logger.warn("motion measurement failed", { cause: e });
      return [];
    }),
  ]);
  const loudness: number[] = [];
  for (const s of secondsFromFrames(audio)) loudness[s.t] = s.rmsDb;
  return { audio, loudness, motion };
}

function motionPerSecond(sourcePath: string, timeoutMs: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      FFMPEG_PATH,
      ["-v", "error", "-i", sourcePath, "-an", "-vf", `fps=${MFPS},scale=${MW}:${MH},format=gray`, "-f", "rawvideo", "pipe:1"],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: FFMPEG_ENV, timeout: timeoutMs },
    );
    const size = MW * MH;
    const out: number[] = [];
    let rest = Buffer.alloc(0);
    let prev: Buffer | null = null;
    let n = 0;
    p.stdout.on("data", (chunk: Buffer) => {
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= size) {
        const frame = Buffer.from(rest.subarray(0, size));
        rest = rest.subarray(size);
        if (prev) {
          let sum = 0;
          for (let i = 0; i < size; i++) sum += Math.abs(frame[i]! - prev[i]!);
          const sec = Math.floor(n / MFPS);
          out[sec] = Math.max(out[sec] ?? 0, sum / size);
        }
        prev = frame;
        n++;
      }
    });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`ffmpeg exit ${code}`))));
  });
}

/** How far each second stands out from the half minute either side of it. */
function standout(series: number[]): number[] {
  return Array.from(series, (v, i) => {
    if (v === undefined) return 0;
    const near = series.slice(Math.max(0, i - 30), i + 31).filter((x) => x !== undefined).sort((a, b) => a - b);
    const median = near[near.length >> 1]!;
    const spread = near.map((x) => Math.abs(x - median)).sort((a, b) => a - b)[near.length >> 1]!;
    return (v - median) / Math.max(spread, 1);
  });
}

/**
 * The few seconds that stand out most in sound or picture and that the survey
 * said nothing about. Each only earns a closer look, which it usually fails.
 */
export function unexplainedSpikes(signals: Signals, known: Candidate[], count: number): Candidate[] {
  const out: Candidate[] = [];
  const loud = standout(signals.loudness);
  const move = standout(signals.motion);
  const ranked = Array.from({ length: Math.max(loud.length, move.length) }, (_, t) => ({
    t,
    v: (loud[t] ?? 0) + 0.5 * (move[t] ?? 0),
  })).sort((a, b) => b.v - a.v);
  for (const { t } of ranked) {
    if (out.length >= count) break;
    if ([...known, ...out].some((c) => t > c.start - 12 && t < c.end + 12)) continue;
    out.push({
      start: Math.max(0, t - 6),
      end: t + 6,
      lead: "Nothing was noted here. The sound or picture changed suddenly, which is often just music, an edit or an engine.",
      promise: -1,
      source: "signal",
    });
  }
  return out;
}
