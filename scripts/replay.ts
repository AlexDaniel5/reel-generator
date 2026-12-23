/**
 * Offline replay of a recorded live session through the peak detector, for
 * tuning thresholds/lag without waiting for the stream to do something again.
 *
 *   npm run live:replay -- <sessionId> [--threshold 55] [--lag 7] [--csv out.csv]
 *
 * Reads storage/live-logs/<session>/{chat,audio}.jsonl (written by the monitor)
 * and feeds them in arrival order: chat by receive time, audio as if it lands
 * ~6s behind wall clock (the measured HLS latency).
 */
import { promises as fs, createReadStream } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { config } from "@/lib/config";
import { run, runFfmpeg } from "@/lib/video/ffmpeg";
import { ChatTimeline } from "@/lib/live/chat-features";
import { AudioTimeline, MotionTimeline, type AudioFrame, type VideoFrameStat } from "@/lib/live/audio";
import { PeakDetector, DEFAULT_DETECTOR_OPTIONS } from "@/lib/live/detector";
import { ClipPlanner } from "@/lib/live/planner";
import type { DetectedMoment } from "@/lib/live/types";
import type { ChatMessage } from "@/lib/live/types";

async function readJsonl<T>(file: string): Promise<T[]> {
  const out: T[] = [];
  try {
    await fs.access(file);
  } catch {
    return out;
  }
  const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* partial last line */
    }
  }
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const sessionId = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
  if (!sessionId) throw new Error("usage: replay <sessionId> [--threshold N] [--lag S] [--csv file]");
  const dir = path.join(config.storage.path, "live-logs", sessionId);
  const chatRaw = await readJsonl<{ t: number; u: number; n: string; c: string; e: string[] }>(path.join(dir, "chat.jsonl"));
  const audioRaw = await readJsonl<{ s: number; f: Array<[number, number]>; v?: Array<[number, number, number]> }>(path.join(dir, "audio.jsonl"));
  if (!chatRaw.length) throw new Error(`no chat log in ${dir}`);

  const msgs: ChatMessage[] = chatRaw
    .map((m, i) => ({ id: String(i), receivedAt: m.t, userId: m.u, username: m.n, content: m.c, emotes: m.e ?? [], isSubscriber: false }))
    .sort((a, b) => a.receivedAt - b.receivedAt);
  const frames: AudioFrame[] = [];
  const vstats: VideoFrameStat[] = [];
  for (const seg of audioRaw) {
    seg.f.forEach(([db, zcr], i) => frames.push({ t: seg.s + i * 50, db, zcr }));
    for (const [dt, motion, cut] of seg.v ?? []) vstats.push({ t: seg.s + dt, motion, cut: cut === 1 });
  }
  vstats.sort((a, b) => a.t - b.t);
  frames.sort((a, b) => a.t - b.t);

  const chat = new ChatTimeline(1200);
  const audio = new AudioTimeline(20 * 60_000);
  const opts = {
    ...DEFAULT_DETECTOR_OPTIONS,
    threshold: Number(arg("threshold") ?? config.live.threshold),
    lagSec: Number(arg("lag") ?? config.live.chatLagSec),
    warmupSec: Number(arg("warmup") ?? config.live.warmupSec),
  };
  const motion = new MotionTimeline(20 * 60_000);
  const det = new PeakDetector(chat, audio, opts, motion);
  let vi = 0;

  const t0 = Math.floor(msgs[0]!.receivedAt / 1000);
  const t1 = Math.floor(msgs[msgs.length - 1]!.receivedAt / 1000);
  let mi = 0;
  let ai = 0;
  const rows: string[] = ["t,fused,chat,audio,users,react,zReact,zUsers,unison,audioZ"];
  const raw: DetectedMoment[] = [];
  const moments: DetectedMoment[] = [];
  const planner = new ClipPlanner();
  for (let t = t0; t <= t1; t++) {
    while (mi < msgs.length && msgs[mi]!.receivedAt < (t + 1) * 1000) chat.add(msgs[mi++]!);
    const batch: AudioFrame[] = [];
    while (ai < frames.length && frames[ai]!.t < (t - 6) * 1000) batch.push(frames[ai++]!);
    if (batch.length) audio.add(batch);
    const vb: VideoFrameStat[] = [];
    while (vi < vstats.length && vstats[vi]!.t < (t - 6) * 1000) vb.push(vstats[vi++]!);
    if (vb.length) motion.add(vb);
    const m = det.tick(t);
    const s = det.recent[det.recent.length - 1]!;
    rows.push([s.t, s.fused, s.chat, s.audio, s.users, s.react, s.zReact, s.zUsers, s.unisonShare, s.audioZ].map((x) => (typeof x === "number" ? Math.round(x * 100) / 100 : x)).join(","));
    // Replay clock: chat receive time t; footage edge ~6s behind.
    if (m) {
      raw.push(m);
      planner.offer(m, t * 1000);
    }
    for (const p of planner.due((t - 6) * 1000, t * 1000)) {
      moments.push(p.moment);
      planner.markSaved(p.moment.clipStart, p.moment.clipEnd, p.moment.score, t * 1000);
    }
  }
  for (const p of planner.due(null, Infinity, true)) moments.push(p.moment);

  const fused = det.recent.map((r) => r.fused).sort((a, b) => a - b);
  const pct = (q: number) => fused[Math.floor(q * (fused.length - 1))]?.toFixed(1);
  console.log(`session ${sessionId}: ${msgs.length} chat msgs, ${frames.length} audio frames, ${t1 - t0}s`);
  console.log(`opts threshold=${opts.threshold} lag=${opts.lagSec}`);
  console.log(`fused score (last ${fused.length}s) p50=${pct(0.5)} p90=${pct(0.9)} p99=${pct(0.99)} max=${pct(1)}`);
  console.log(`${raw.length} detections → ${moments.length} clips:`);
  for (const m of moments) {
    console.log(
      `  ${new Date(m.peakAt).toISOString().slice(11, 19)}  score ${m.score}  ${m.kind.padEnd(8)} ${Math.round((m.clipEnd - m.clipStart) / 1000)}s  ${m.title}`,
    );
    console.log(`      ${m.reason}`);
  }
  const csv = arg("csv");
  if (csv) await fs.writeFile(csv, rows.join("\n"));

  // --cut <dir>: for VOD datasets, cut each moment from the 720p VOD plus a
  // 3x3 contact sheet so the picks can be reviewed visually.
  const cutDir = arg("cut");
  if (cutDir && moments.length) {
    const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")) as { slug: string; uuid: string; fromSec: number; t0: number };
    const { stdout } = await run(config.videoSource.ytdlpPath, ["-g", "-f", "720p60/720p/best", "--no-warnings", `https://kick.com/${meta.slug}/videos/${meta.uuid}`], { timeoutMs: 120_000 });
    const url = stdout.trim().split(/\r?\n/).pop()!;
    await fs.mkdir(cutDir, { recursive: true });
    for (const [i, m] of moments.entries()) {
      const off = meta.fromSec + (m.clipStart - meta.t0) / 1000;
      const dur = (m.clipEnd - m.clipStart) / 1000;
      const base = path.join(cutDir, `${String(i + 1).padStart(2, "0")}-${m.kind}`);
      await runFfmpeg(["-y", "-v", "error", "-ss", off.toFixed(2), "-i", url, "-t", dur.toFixed(2), "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-movflags", "+faststart", `${base}.mp4`], 300_000);
      await runFfmpeg(["-y", "-v", "error", "-i", `${base}.mp4`, "-vf", `fps=9/${dur.toFixed(2)},scale=426:-2,tile=3x3`, "-frames:v", "1", `${base}.jpg`], 120_000);
      await fs.writeFile(`${base}.txt`, [m.title, m.reason, `peak +${((m.peakAt - m.clipStart) / 1000).toFixed(1)}s of ${dur.toFixed(1)}s`, "", ...m.chatSamples].join("\n"));
      console.log(`cut ${base}.mp4 (vod offset ${off.toFixed(0)}s)`);
    }
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
