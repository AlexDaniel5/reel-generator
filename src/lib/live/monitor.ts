import { promises as fs } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { getStorage } from "@/lib/storage";
import { getChannelInfo, playbackUrlViaYtdlp } from "./kick";
import { KickChat } from "./chat";
import { HlsRecorder } from "./hls";
import { AudioTimeline, MotionTimeline, decodeSegment, framesFromPcm, motionFromGray } from "./audio";
import { ChatTimeline } from "./chat-features";
import { PeakDetector, DEFAULT_DETECTOR_OPTIONS, type DetectorOptions } from "./detector";
import { estimateLag } from "./lag";
import { cutClip, type CutResult } from "./cutter";
import { ClipPlanner, DEFAULT_PLANNER_OPTIONS } from "./planner";
import type { BufferedSegment, ChannelInfo, DetectedMoment, MonitorStats } from "./types";

/**
 * Live monitor: records a Kick stream into a rolling buffer, follows chat,
 * scores entertainment once per second and saves clips of detected peaks.
 * Runs as its own long-lived process (`npm run live`), writing sessions and
 * clips to the same DB/storage the web UI reads.
 */

export interface MonitorOptions {
  channel: string;
  detector?: Partial<DetectorOptions>;
  /** Stop automatically after this many seconds (testing). */
  maxRuntimeSec?: number;
}

export class LiveMonitor {
  private sessionId = "";
  private info: ChannelInfo | null = null;
  private recorder: HlsRecorder;
  private chat: KickChat | null = null;
  private chatTl = new ChatTimeline(1200);
  private audioTl = new AudioTimeline(20 * 60_000);
  private motionTl = new MotionTimeline(20 * 60_000);
  private lastGray: Buffer | null = null;
  private lastGraySeq = -1;
  private detector: PeakDetector;
  private planner = new ClipPlanner({ ...DEFAULT_PLANNER_OPTIONS, maxPerHour: config.live.maxClipsPerHour });
  private audioQueue: BufferedSegment[] = [];
  private audioBusy = false;
  private timers: NodeJS.Timeout[] = [];
  private stopping = false;
  private lastRefreshAt = 0;
  private lastTickSec = 0;
  private signalLog: fs.FileHandle | null = null;
  private chatLog: fs.FileHandle | null = null;
  private audioLog: fs.FileHandle | null = null;
  private workDir: string;
  private startedAt = Date.now();
  private stats: MonitorStats;
  private cutting = false;
  private done: Promise<void>;
  private resolveDone!: () => void;

  constructor(private readonly opts: MonitorOptions) {
    this.workDir = path.join(config.storage.path, ".live", opts.channel);
    this.recorder = new HlsRecorder({
      dir: path.join(this.workDir, "segments"),
      maxHeight: config.live.maxHeight,
      bufferMs: config.live.bufferSec * 1000,
    });
    this.detector = new PeakDetector(
      this.chatTl,
      this.audioTl,
      {
      ...DEFAULT_DETECTOR_OPTIONS,
      threshold: config.live.threshold,
      lagSec: config.live.chatLagSec,
      prerollSec: config.live.prerollSec,
      maxPostrollSec: config.live.maxPostrollSec,
      minClipSec: config.live.minClipSec,
      maxClipSec: config.live.maxClipSec,
      warmupSec: config.live.warmupSec,
      ...opts.detector,
      },
      this.motionTl,
    );
    this.stats = {
      state: "starting",
      channel: opts.channel,
      streamTitle: "",
      category: null,
      viewers: 0,
      bufferedSec: 0,
      segmentsFetched: 0,
      segmentErrors: 0,
      chatConnected: false,
      chatRate: 0,
      chatBaseline: 0,
      audioDb: null,
      excitement: 0,
      warmupLeftSec: 0,
      lastSegmentAt: null,
      latencySec: null,
      momentsDetected: 0,
      clipsSaved: 0,
      lastError: null,
      updatedAt: Date.now(),
    };
    this.done = new Promise((r) => (this.resolveDone = r));
  }

  get id(): string {
    return this.sessionId;
  }

  async start(): Promise<void> {
    await this.claimChannel();
    // Fresh segment dir: stale segments from a crashed run aren't reusable.
    await fs.rm(path.join(this.workDir, "segments"), { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(this.workDir, { recursive: true });

    const session = await prisma.liveSession.create({
      data: { channel: this.opts.channel, status: "starting", pid: process.pid },
    });
    this.sessionId = session.id;
    logger.info("live session started", { sessionId: this.sessionId, channel: this.opts.channel });

    if (config.live.logSignals) {
      const dir = path.join(config.storage.path, "live-logs", this.sessionId);
      await fs.mkdir(dir, { recursive: true });
      this.signalLog = await fs.open(path.join(dir, "signals.jsonl"), "a");
      // Raw inputs too, so the detector can be replayed/tuned offline
      // (scripts/replay.ts) against exactly what happened on stream.
      this.chatLog = await fs.open(path.join(dir, "chat.jsonl"), "a");
      this.audioLog = await fs.open(path.join(dir, "audio.jsonl"), "a");
    }

    this.recorder.on("segment", (seg) => this.onSegment(seg));
    this.recorder.on("needsRefresh", (reason) => void this.refreshPlayback(reason));
    this.recorder.on("ended", () => void this.refreshPlayback("playlist ended"));
    this.recorder.on("error", (msg) => (this.stats.lastError = `hls: ${msg}`));

    await this.refreshInfo(true);
    await this.recorder.start();

    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => void this.refreshInfo(false), 60_000));
    this.timers.push(setInterval(() => void this.heartbeat(), 5_000));
    if (config.live.autoLag) this.timers.push(setInterval(() => this.calibrateLag(), 5 * 60_000));
    if (this.opts.maxRuntimeSec) {
      this.timers.push(setTimeout(() => void this.stop("max runtime reached"), this.opts.maxRuntimeSec * 1000));
    }
    void this.heartbeat();
  }

  /** Resolves when the monitor has fully stopped. */
  wait(): Promise<void> {
    return this.done;
  }

  /** Refuse to double-record a channel; mark dead sessions stopped. */
  private async claimChannel(): Promise<void> {
    const active = await prisma.liveSession.findMany({
      where: { channel: this.opts.channel, endedAt: null },
    });
    for (const s of active) {
      const fresh = Date.now() - s.heartbeatAt.getTime() < 30_000;
      if (fresh && s.pid && s.pid !== process.pid && isAlive(s.pid)) {
        throw new Error(`A monitor for "${this.opts.channel}" is already running (pid ${s.pid}).`);
      }
      await prisma.liveSession.update({
        where: { id: s.id },
        data: { status: "stopped", endedAt: new Date(), error: s.error ?? "monitor exited unexpectedly" },
      });
      // Clips stuck mid-cut in a dead session will never finish.
      await prisma.liveClip.updateMany({
        where: { sessionId: s.id, status: "cutting" },
        data: { status: "failed", error: "monitor exited before the clip was cut" },
      });
    }
  }

  private async refreshInfo(initial: boolean): Promise<void> {
    try {
      const info = await getChannelInfo(this.opts.channel);
      const wasLive = this.info?.isLive ?? false;
      this.info = info;
      this.stats.streamTitle = info.title;
      this.stats.category = info.category;
      this.stats.viewers = info.viewers;
      if (!this.chat) {
        this.chat = new KickChat(info.channelId, info.chatroomId);
        this.chat.on("message", (m) => {
          this.chatTl.add(m);
          if (this.chatLog) {
            void this.chatLog
              .write(JSON.stringify({ t: m.receivedAt, u: m.userId, n: m.username, c: m.content, e: m.emotes }) + "\n")
              .catch(() => {});
          }
        });
        this.chat.on("status", (s) => (this.stats.chatConnected = s.connected));
        this.chat.start();
      }
      if (info.isLive) {
        if (initial || !wasLive) {
          logger.info("channel is live", { title: info.title, viewers: info.viewers, category: info.category });
          await this.useFreshPlaybackUrl(info);
        }
        if (this.stats.state === "offline" || this.stats.state === "starting") this.stats.state = "live";
      } else {
        if (wasLive || initial) logger.info("channel is offline; waiting");
        this.stats.state = "offline";
      }
      if (this.sessionId) {
        await prisma.liveSession
          .update({
            where: { id: this.sessionId },
            data: { streamTitle: info.title, livestreamId: info.livestreamId ? String(info.livestreamId) : null },
          })
          .catch(() => {});
      }
    } catch (e) {
      const msg = (e as Error).message;
      this.stats.lastError = `channel info: ${msg}`;
      logger.warn("channel info refresh failed", { cause: msg });
      if (initial) {
        // Try to keep going with yt-dlp's extractor for the stream URL.
        const url = await playbackUrlViaYtdlp(config.videoSource.ytdlpPath, this.opts.channel);
        if (url) {
          this.recorder.setMasterUrl(url);
          this.stats.state = "live";
        }
      }
    }
  }

  private async useFreshPlaybackUrl(info: ChannelInfo): Promise<void> {
    let url = info.playbackUrl;
    if (!url) url = await playbackUrlViaYtdlp(config.videoSource.ytdlpPath, this.opts.channel);
    if (url) this.recorder.setMasterUrl(url);
    else this.stats.lastError = "no playback url available";
  }

  private async refreshPlayback(reason: string): Promise<void> {
    if (this.stopping) return;
    const wait = Math.max(0, 10_000 - (Date.now() - this.lastRefreshAt));
    this.lastRefreshAt = Date.now() + wait;
    if (wait) await sleep(wait);
    if (this.stopping) return;
    this.stats.state = "reconnecting";
    logger.info("refreshing playback url", { reason });
    try {
      const info = await getChannelInfo(this.opts.channel);
      this.info = info;
      if (!info.isLive) {
        this.stats.state = "offline";
        logger.info("stream is offline");
        // Retry later; refreshInfo's minute timer will also flip back to live.
        setTimeout(() => void this.refreshPlayback("waiting for stream"), 30_000);
        return;
      }
      await this.useFreshPlaybackUrl(info);
      this.stats.state = "live";
    } catch (e) {
      this.stats.lastError = `refresh: ${(e as Error).message}`;
      const url = await playbackUrlViaYtdlp(config.videoSource.ytdlpPath, this.opts.channel);
      if (url) {
        this.recorder.setMasterUrl(url);
        this.stats.state = "live";
      } else {
        setTimeout(() => void this.refreshPlayback("retry after failure"), 15_000);
      }
    }
  }

  private onSegment(seg: BufferedSegment): void {
    this.stats.lastSegmentAt = Date.now();
    this.audioQueue.push(seg);
    // If analysis falls behind (slow disk/CPU), drop the oldest backlog rather
    // than drifting further and further from live.
    if (this.audioQueue.length > 15) this.audioQueue.splice(0, this.audioQueue.length - 15);
    void this.drainAudio();
  }

  private async drainAudio(): Promise<void> {
    if (this.audioBusy) return;
    this.audioBusy = true;
    try {
      while (this.audioQueue.length) {
        const seg = this.audioQueue.shift()!;
        try {
          const { pcm, gray } = await decodeSegment(seg.file);
          const frames = framesFromPcm(pcm, seg.start);
          this.audioTl.add(frames);
          // Motion continuity only across consecutive segments.
          const m = motionFromGray(gray, seg.start, seg.seq === this.lastGraySeq + 1 ? this.lastGray : null);
          this.lastGray = m.last;
          this.lastGraySeq = seg.seq;
          this.motionTl.add(m.stats);
          if (this.audioLog && frames.length) {
            // Compact: segment start + per-50ms [dB, zcr] pairs + motion samples.
            void this.audioLog
              .write(
                JSON.stringify({
                  s: frames[0]!.t,
                  f: frames.map((f) => [Math.round(f.db * 10) / 10, Math.round(f.zcr * 1000) / 1000]),
                  v: m.stats.map((x) => [x.t - seg.start, Math.round(x.motion * 10) / 10, x.cut ? 1 : 0]),
                }) + "\n",
              )
              .catch(() => {});
          }
        } catch (e) {
          logger.debug("audio analysis failed for segment", { seq: seg.seq, cause: (e as Error).message });
        }
      }
    } finally {
      this.audioBusy = false;
    }
  }

  private tick(): void {
    if (this.stopping) return;
    // Score the last *complete* second; catch up if a tick was delayed.
    const target = Math.floor(Date.now() / 1000) - 2;
    if (!this.lastTickSec) this.lastTickSec = target - 1;
    while (this.lastTickSec < target) {
      this.lastTickSec++;
      // Chat-only scoring is meaningless without footage; don't detect while
      // the stream is down (but keep baselines warm from chat).
      const moment = this.detector.tick(this.lastTickSec);
      const last = this.detector.recent[this.detector.recent.length - 1];
      if (last) {
        this.stats.excitement = Math.round(last.fused);
        if (this.signalLog) {
          void this.signalLog
            .write(
              JSON.stringify({
                t: last.t,
                f: r1(last.fused),
                c: r1(last.chat),
                a: r1(last.audio),
                u: last.users,
                r: last.react,
                zr: r1(last.zReact),
                zu: r1(last.zUsers),
                un: r1(last.unisonShare),
                az: r1(last.audioZ),
                vz: r1(last.videoZ),
              }) + "\n",
            )
            .catch(() => {});
        }
      }
      if (moment && this.stats.state !== "offline") this.onMoment(moment);
    }
    void this.processPending();
  }

  private onMoment(m: DetectedMoment): void {
    this.stats.momentsDetected++;
    const r = this.planner.offer(m, Date.now());
    const pm = "pending" in r ? r.pending.moment : m;
    switch (r.action) {
      case "merged":
        this.recorder.pin(pm.id, pm.clipStart - 2000, pm.clipEnd + 2000);
        logger.info("moment merged into pending clip", { score: pm.score, lenSec: Math.round((pm.clipEnd - pm.clipStart) / 1000) });
        return;
      case "duplicate":
        logger.info("moment skipped (duplicate of saved clip)", { score: m.score });
        return;
      case "budget":
        logger.info("moment skipped (hourly budget spent)", { score: m.score, floor: r.floor });
        return;
      case "new":
        logger.info("moment detected", {
          kind: m.kind,
          score: m.score,
          title: m.title,
          peakAt: new Date(m.peakAt).toISOString(),
          lenSec: Math.round((m.clipEnd - m.clipStart) / 1000),
          reason: m.reason,
        });
        this.recorder.pin(pm.id, pm.clipStart - 2000, pm.clipEnd + 2000);
    }
  }

  private async processPending(force = false): Promise<void> {
    if (this.cutting) return;
    const ready = this.planner.due(this.recorder.edge, Date.now(), force);
    if (!ready.length) return;
    this.cutting = true;
    try {
      for (const p of ready) {
        await this.saveClip(p.moment);
        this.recorder.unpin(p.moment.id);
      }
    } finally {
      this.cutting = false;
    }
  }

  private async saveClip(m: DetectedMoment): Promise<void> {
    const segs = this.recorder.segmentsBetween(m.clipStart, m.clipEnd);
    const row = await prisma.liveClip.create({
      data: {
        sessionId: this.sessionId,
        kind: m.kind,
        title: m.title,
        reason: m.reason,
        score: m.score,
        peakAt: new Date(m.peakAt),
        startAt: new Date(m.clipStart),
        endAt: new Date(m.clipEnd),
        durationSec: (m.clipEnd - m.clipStart) / 1000,
        signals: JSON.stringify({ ...m.signals, topEmotes: m.topEmotes }),
        chatSample: JSON.stringify(m.chatSamples),
        status: "cutting",
      },
    });
    let cut: CutResult | null = null;
    try {
      cut = await cutClip(segs, m.clipStart, m.clipEnd, m.peakAt, path.join(this.workDir, "cuts"), row.id);
      const storage = getStorage();
      const base = `projects/live/${this.sessionId}`;
      const videoKey = await storage.saveFile(cut.videoFile, `${base}/${row.id}.mp4`);
      let thumbKey: string | null = null;
      try {
        thumbKey = await storage.saveFile(cut.thumbFile, `${base}/${row.id}.jpg`);
      } catch {
        /* thumbnail is optional */
      }
      await prisma.liveClip.update({
        where: { id: row.id },
        data: {
          status: "ready",
          storagePath: videoKey,
          thumbPath: thumbKey,
          startAt: new Date(cut.start),
          endAt: new Date(cut.end),
          durationSec: cut.durationSec,
        },
      });
      this.planner.markSaved(cut.start, cut.end, m.score, Date.now());
      this.stats.clipsSaved++;
      logger.info("clip saved", { clipId: row.id, title: m.title, sec: Math.round(cut.durationSec), path: videoKey });
      if (config.live.autoVertical) {
        const { startLiveVerticalRender } = await import("./vertical");
        await startLiveVerticalRender(row.id).catch((e) =>
          logger.warn("could not start the vertical render", { clipId: row.id, cause: (e as Error).message }),
        );
      }
    } catch (e) {
      const msg = (e as Error).message;
      logger.error("clip cut failed", { clipId: row.id, cause: msg });
      this.stats.lastError = `cut: ${msg}`;
      await prisma.liveClip.update({ where: { id: row.id }, data: { status: "failed", error: msg } }).catch(() => {});
    } finally {
      // Storage keeps its own copy, so nothing should pile up in the work dir.
      if (cut) for (const f of [cut.videoFile, cut.thumbFile]) await fs.rm(f, { force: true }).catch(() => {});
    }
  }

  private calibrateLag(): void {
    const est = estimateLag(this.detector.recent, this.audioTl, 3, 15);
    if (!est) return;
    const old = this.detector.opts.lagSec;
    const next = Math.round((0.7 * old + 0.3 * est.lagSec) * 10) / 10;
    logger.info("chat lag calibration", { estimate: est.lagSec, corr: est.corr, old, next });
    this.detector.opts = { ...this.detector.opts, lagSec: next };
  }

  private async heartbeat(): Promise<void> {
    if (!this.sessionId) return;
    // The UI requests a stop by flagging the session (signals aren't graceful
    // on Windows), so check before overwriting the status.
    if (!this.stopping) {
      const row = await prisma.liveSession.findUnique({ where: { id: this.sessionId }, select: { status: true } }).catch(() => null);
      if (row?.status === "stopping") {
        void this.stop("stop requested from UI");
        return;
      }
    }
    const segs = this.recorder.segments;
    this.stats.bufferedSec = segs.length ? Math.round(segs.reduce((a, s) => a + s.durationMs, 0) / 1000) : 0;
    this.stats.segmentsFetched = this.recorder.fetched;
    this.stats.segmentErrors = this.recorder.errors;
    const edge = this.recorder.edge;
    this.stats.latencySec = edge ? Math.round((Date.now() - edge) / 100) / 10 : null;
    const nowSec = Math.floor(Date.now() / 1000) - 2;
    const w = this.chatTl.window(nowSec - 9, nowSec);
    this.stats.chatRate = Math.round((w.msgs / 10) * 10) / 10;
    const recent = this.detector.recent.slice(-300);
    this.stats.chatBaseline = recent.length
      ? Math.round((recent.map((r) => r.users).sort((a, b) => a - b)[Math.floor(recent.length / 2)]! / 5) * 10) / 10
      : 0;
    const aud = this.audioTl.seconds(nowSec - 20, nowSec);
    this.stats.audioDb = aud.length ? Math.round(aud[aud.length - 1]!.rmsDb) : null;
    this.stats.warmupLeftSec = this.detector.warmupLeftSec;
    this.stats.updatedAt = Date.now();
    // Footage stopped arriving while we think we're live → surface it.
    if (this.stats.state === "live" && this.stats.lastSegmentAt && Date.now() - this.stats.lastSegmentAt > 45_000) {
      this.stats.state = "reconnecting";
    }
    await prisma.liveSession
      .update({
        where: { id: this.sessionId },
        data: {
          status: this.stats.state,
          stats: JSON.stringify({ ...this.stats, lagSec: this.detector.opts.lagSec, threshold: this.detector.opts.threshold }),
          heartbeatAt: new Date(),
          error: this.stats.lastError,
        },
      })
      .catch((e) => logger.warn("heartbeat failed", { cause: (e as Error).message }));
  }

  async stop(reason = "stopped"): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    logger.info("stopping live monitor", { reason, pending: this.planner.pending.length });
    for (const t of this.timers) clearInterval(t);
    this.chat?.stop();
    // Save whatever pending moments the buffer can still cover.
    while (this.cutting) await sleep(200);
    await this.processPending(true).catch(() => {});
    await this.recorder.stop();
    this.stats.state = "stopped";
    await this.heartbeat();
    await prisma.liveSession
      .update({ where: { id: this.sessionId }, data: { status: "stopped", endedAt: new Date() } })
      .catch(() => {});
    for (const h of [this.signalLog, this.chatLog, this.audioLog]) await h?.close().catch(() => {});
    await fs.rm(path.join(this.workDir, "segments"), { recursive: true, force: true }).catch(() => {});
    if (config.live.autoVertical) {
      // The process exits after this, which would leave reels half-rendered.
      const { liveVerticalRendersDone } = await import("./vertical");
      await liveVerticalRendersDone();
    }
    this.resolveDone();
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (x: number) => Math.round(x * 10) / 10;
