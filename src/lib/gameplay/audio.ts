import { promises as fs } from "node:fs";
import path from "node:path";
import { runFfmpeg } from "@/lib/video/ffmpeg";
import { logger } from "@/lib/logger";
import type { AudioMoment } from "./types";

/**
 * Audio-energy peak detection — the primary highlight signal for Smash footage.
 * Loud moments (a crowd pop, a kill confirm, a hit, a commentator spike) stand
 * out as prominent local maxima in the loudness envelope. On a real tournament
 * VOD the strongest peak reliably lands on a big play (e.g. a game-ending KO),
 * which is why this drives selection rather than the brittle HUD OCR.
 *
 * We decode the audio to a low-rate mono PCM file (writing to disk rather than
 * piping, since the shared `run` helper stringifies stdout and would corrupt
 * binary), compute an RMS envelope over fixed windows, and return prominent
 * peaks ranked by how many times the baseline energy they reach. Cheap and
 * language-agnostic.
 */

const SAMPLE_RATE = 4000; // Hz, mono — enough for a loudness envelope
const WINDOW_SEC = 0.5; // envelope resolution
const MIN_PEAK_SPACING_SEC = 3; // a peak must be the local max within +/- this
const MAX_PEAKS = 60; // keep the most prominent; selection uses the top few

/** Detect audio-energy peaks, ranked by prominence (strongest first). Returns
 *  [] when there is no usable audio track. */
export async function detectAudioPeaks(
  sourcePath: string,
  workDir: string,
  timeoutMs?: number,
): Promise<AudioMoment[]> {
  const rawPath = path.join(workDir, "audio.s16le");
  try {
    await fs.mkdir(workDir, { recursive: true });
    await runFfmpeg(
      ["-y", "-i", sourcePath, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", rawPath],
      timeoutMs,
    );
  } catch (e) {
    logger.warn("no usable audio track for peak detection", { cause: e });
    return [];
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(rawPath);
  } catch {
    return [];
  } finally {
    await fs.rm(rawPath, { force: true }).catch(() => {});
  }

  const samplesPerWindow = Math.max(1, Math.round(SAMPLE_RATE * WINDOW_SEC));
  const totalSamples = Math.floor(buf.length / 2); // 16-bit
  if (totalSamples === 0) return [];

  // RMS per window.
  const env: number[] = [];
  for (let s = 0; s < totalSamples; s += samplesPerWindow) {
    let sumSq = 0;
    let n = 0;
    const end = Math.min(totalSamples, s + samplesPerWindow);
    for (let i = s; i < end; i++) {
      const v = buf.readInt16LE(i * 2) / 32768;
      sumSq += v * v;
      n++;
    }
    env.push(n > 0 ? Math.sqrt(sumSq / n) : 0);
  }
  if (env.length < 3) return [];

  const mean = env.reduce((a, b) => a + b, 0) / env.length;
  if (mean <= 0) return [];
  const sd = Math.sqrt(env.reduce((a, b) => a + (b - mean) ** 2, 0) / env.length);
  const threshold = mean + sd;
  const nb = Math.max(1, Math.round(MIN_PEAK_SPACING_SEC / WINDOW_SEC));

  const peaks: AudioMoment[] = [];
  for (let i = nb; i < env.length - nb; i++) {
    const v = env[i]!;
    if (v < threshold) continue;
    let isMax = true;
    for (let j = i - nb; j <= i + nb; j++) {
      if (env[j]! > v) {
        isMax = false;
        break;
      }
    }
    if (!isMax) continue;
    peaks.push({ t: +(i * WINDOW_SEC).toFixed(2), strength: +(v / mean).toFixed(2) });
  }

  peaks.sort((a, b) => b.strength - a.strength);
  return peaks.slice(0, MAX_PEAKS);
}
