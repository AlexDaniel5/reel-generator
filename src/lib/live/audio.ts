import { spawn } from "node:child_process";
import { FFMPEG_ENV, FFMPEG_PATH } from "@/lib/video/ffmpeg";
import type { AudioSecond, BufferedSegment } from "./types";

const RATE = 16_000;
const FRAME = RATE / 20; // 50ms

/** Decode a media file's audio to mono 16-bit PCM in memory. */
export function decodePcm(file: string, timeoutMs = 20_000): Promise<Int16Array> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      FFMPEG_PATH,
      ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "pipe:1"],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: FFMPEG_ENV },
    );
    const chunks: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (c: Buffer) => chunks.push(c));
    p.stderr.on("data", (c: Buffer) => (err += c.toString()));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && chunks.length === 0) return reject(new Error(`ffmpeg exit ${code}: ${err.slice(-300)}`));
      const buf = Buffer.concat(chunks);
      const aligned = buf.subarray(0, buf.length - (buf.length % 2));
      const out = new Int16Array(aligned.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = aligned.readInt16LE(i * 2);
      resolve(out);
    });
  });
}

export interface VideoFrameStat {
  t: number; // content epoch ms
  /** Mean absolute luma change vs the previous sampled frame (0-255). */
  motion: number;
  /** True when this frame looks like a hard cut. */
  cut: boolean;
}

const VW = 64;
const VH = 36;
const VFPS = 5;

/**
 * Decode one segment once, producing both the audio PCM (stdout) and tiny
 * grayscale frames (fd 3) for a cheap motion / scene-cut signal.
 */
export function decodeSegment(file: string, timeoutMs = 20_000): Promise<{ pcm: Int16Array; gray: Buffer }> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      FFMPEG_PATH,
      [
        "-v", "error", "-i", file,
        "-map", "0:a:0?", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "pipe:1",
        "-map", "0:v:0?", "-vf", `fps=${VFPS},scale=${VW}:${VH},format=gray`, "-f", "rawvideo", "pipe:3",
      ],
      { stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true, env: FFMPEG_ENV },
    );
    const a: Buffer[] = [];
    const v: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout!.on("data", (c: Buffer) => a.push(c));
    (p.stdio[3] as NodeJS.ReadableStream).on("data", (c: Buffer) => v.push(c));
    p.stderr!.on("data", (c: Buffer) => (err += c.toString()));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && a.length === 0 && v.length === 0) return reject(new Error(`ffmpeg exit ${code}: ${err.slice(-300)}`));
      const buf = Buffer.concat(a);
      const aligned = buf.subarray(0, buf.length - (buf.length % 2));
      const pcm = new Int16Array(aligned.length / 2);
      for (let i = 0; i < pcm.length; i++) pcm[i] = aligned.readInt16LE(i * 2);
      resolve({ pcm, gray: Buffer.concat(v) });
    });
  });
}

/** Motion per sampled frame; `prev` is the last frame of the previous segment. */
export function motionFromGray(gray: Buffer, start: number, prev: Buffer | null): { stats: VideoFrameStat[]; last: Buffer | null } {
  const size = VW * VH;
  const stats: VideoFrameStat[] = [];
  let last = prev;
  for (let off = 0; off + size <= gray.length; off += size) {
    const f = gray.subarray(off, off + size);
    if (last) {
      let sum = 0;
      let big = 0;
      for (let i = 0; i < size; i++) {
        const d = Math.abs(f[i]! - last[i]!);
        sum += d;
        if (d > 40) big++;
      }
      const motion = sum / size;
      // A cut changes most of the picture at once.
      stats.push({ t: start + (off / size) * (1000 / VFPS), motion, cut: big / size > 0.45 && motion > 30 });
    }
    last = Buffer.from(f);
  }
  return { stats, last };
}

export interface AudioFrame {
  t: number; // content epoch ms (frame start)
  db: number;
  zcr: number;
}

/** 50ms loudness / zero-crossing frames for one PCM buffer starting at `start`. */
export function framesFromPcm(pcm: Int16Array, start: number): AudioFrame[] {
  const out: AudioFrame[] = [];
  for (let off = 0; off + FRAME <= pcm.length; off += FRAME) {
    let sumSq = 0;
    let zc = 0;
    let prev = pcm[off]!;
    for (let i = off; i < off + FRAME; i++) {
      const v = pcm[i]! / 32768;
      sumSq += v * v;
      const s = pcm[i]!;
      if ((s >= 0) !== (prev >= 0)) zc++;
      prev = s;
    }
    const rms = Math.sqrt(sumSq / FRAME);
    out.push({
      t: start + (off / RATE) * 1000,
      db: rms > 1e-6 ? 20 * Math.log10(rms) : -120,
      zcr: zc / FRAME,
    });
  }
  return out;
}

/** Collapse frames into per-second features keyed by content-time second. */
export function secondsFromFrames(frames: AudioFrame[]): AudioSecond[] {
  const by = new Map<number, AudioFrame[]>();
  for (const f of frames) {
    const s = Math.floor(f.t / 1000);
    let arr = by.get(s);
    if (!arr) by.set(s, (arr = []));
    arr.push(f);
  }
  const out: AudioSecond[] = [];
  for (const [t, fs] of [...by.entries()].sort((a, b) => a[0] - b[0])) {
    if (fs.length < 4) continue; // partial second at a segment edge
    // Mean of linear power, back to dB (a loud burst counts properly).
    const pw = fs.reduce((a, f) => a + Math.pow(10, f.db / 10), 0) / fs.length;
    const rmsDb = 10 * Math.log10(Math.max(pw, 1e-12));
    const peakDb = Math.max(...fs.map((f) => f.db));
    const mdb = fs.reduce((a, f) => a + f.db, 0) / fs.length;
    const dynamics = Math.sqrt(fs.reduce((a, f) => a + (f.db - mdb) ** 2, 0) / fs.length);
    const voiced = fs.filter((f) => f.db > -50);
    const zcr = voiced.length ? voiced.reduce((a, f) => a + f.zcr, 0) / voiced.length : 0;
    out.push({ t, rmsDb, peakDb, zcr, dynamics });
  }
  return out;
}

/**
 * Analyse one buffered segment. Segment boundaries split seconds, so the caller
 * merges partial seconds (`AudioTimeline.add` handles that by keeping frames).
 */
export async function analyzeSegment(seg: BufferedSegment): Promise<AudioFrame[]> {
  const pcm = await decodePcm(seg.file);
  return framesFromPcm(pcm, seg.start);
}

/** Rolling store of audio frames → per-second features, merged across segments. */
export class AudioTimeline {
  private frames: AudioFrame[] = [];
  constructor(private readonly keepMs: number) {}

  add(frames: AudioFrame[]): void {
    const last = this.frames[this.frames.length - 1];
    for (const f of frames) this.frames.push(f);
    // Segments normally arrive in order; only sort when one didn't.
    if (last && frames.length && frames[0]!.t < last.t) this.frames.sort((a, b) => a.t - b.t);
    const edge = this.frames[this.frames.length - 1]?.t ?? 0;
    const cutoff = edge - this.keepMs;
    let i = 0;
    while (i < this.frames.length && this.frames[i]!.t < cutoff) i++;
    if (i) this.frames.splice(0, i);
  }

  /** Per-second features in [fromSec, toSec] (epoch seconds). */
  seconds(fromSec = -Infinity, toSec = Infinity): AudioSecond[] {
    return secondsFromFrames(this.framesBetween(fromSec * 1000, (toSec + 1) * 1000));
  }

  /** Raw frames in a content-ms range (binary search; frames are sorted). */
  framesBetween(from: number, to: number): AudioFrame[] {
    const lo = this.lowerBound(from);
    const hi = this.lowerBound(to);
    return this.frames.slice(lo, hi);
  }

  private lowerBound(t: number): number {
    let lo = 0;
    let hi = this.frames.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.frames[mid]!.t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get edgeMs(): number | null {
    return this.frames.length ? this.frames[this.frames.length - 1]!.t : null;
  }
}

/** Rolling store of sampled-frame motion stats (content time). */
export class MotionTimeline {
  private stats: VideoFrameStat[] = [];
  constructor(private readonly keepMs: number) {}

  add(stats: VideoFrameStat[]): void {
    for (const s of stats) this.stats.push(s);
    if (stats.length && this.stats.length > stats.length && stats[0]!.t < this.stats[this.stats.length - stats.length - 1]!.t) {
      this.stats.sort((a, b) => a.t - b.t);
    }
    const edge = this.stats[this.stats.length - 1]?.t ?? 0;
    let i = 0;
    while (i < this.stats.length && this.stats[i]!.t < edge - this.keepMs) i++;
    if (i) this.stats.splice(0, i);
  }

  between(from: number, to: number): VideoFrameStat[] {
    return this.stats.filter((s) => s.t >= from && s.t < to);
  }

  /** Mean motion per content second in [fromSec, toSec]. */
  seconds(fromSec: number, toSec: number): Array<{ t: number; motion: number; cuts: number }> {
    const by = new Map<number, { sum: number; n: number; cuts: number }>();
    for (const s of this.between(fromSec * 1000, (toSec + 1) * 1000)) {
      const k = Math.floor(s.t / 1000);
      const b = by.get(k) ?? { sum: 0, n: 0, cuts: 0 };
      b.sum += s.motion;
      b.n++;
      if (s.cut) b.cuts++;
      by.set(k, b);
    }
    return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([t, b]) => ({ t, motion: b.sum / b.n, cuts: b.cuts }));
  }

  get edgeMs(): number | null {
    return this.stats.length ? this.stats[this.stats.length - 1]!.t : null;
  }
}
