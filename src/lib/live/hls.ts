import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import { KICK_UA } from "./kick";
import type { BufferedSegment } from "./types";

/**
 * Rolling HLS recorder.
 *
 * Polls the live media playlist directly (instead of handing the URL to ffmpeg)
 * so each 2s segment keeps its EXT-X-PROGRAM-DATE-TIME. That timestamp is the
 * shared clock that lets chat reactions and audio be lined up with the footage
 * they refer to. Segments are written to `dir` and pruned once older than the
 * buffer window, except those pinned by a pending clip.
 *
 * Failure handling: playlist/segment fetch errors are retried; a stalled
 * playlist (no new segments for `stallMs`) or an auth error (signed URL
 * expired) triggers `needsRefresh`, and the owner supplies a fresh master URL
 * via `setMasterUrl`. A playlist with EXT-X-ENDLIST means the stream ended.
 */

export interface Variant {
  url: string;
  bandwidth: number;
  height: number;
  fps: number;
  name: string;
}

export function parseMasterPlaylist(text: string, baseUrl: string): Variant[] {
  const lines = text.split(/\r?\n/);
  const out: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = line.slice("#EXT-X-STREAM-INF:".length);
    const bw = Number(/BANDWIDTH=(\d+)/.exec(attrs)?.[1] ?? 0);
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(attrs);
    const fps = Number(/FRAME-RATE=([\d.]+)/.exec(attrs)?.[1] ?? 30);
    const name = /VIDEO="([^"]+)"/.exec(attrs)?.[1] ?? "";
    let uri = "";
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!.trim();
      if (l && !l.startsWith("#")) {
        uri = l;
        break;
      }
    }
    if (!uri) continue;
    out.push({
      url: new URL(uri, baseUrl).toString(),
      bandwidth: bw,
      height: res ? Number(res[2]) : 0,
      fps,
      name,
    });
  }
  return out;
}

/** Pick the highest variant at or below maxHeight (prefer higher fps on ties). */
export function pickVariant(variants: Variant[], maxHeight: number): Variant | null {
  const ok = variants.filter((v) => v.height > 0 && v.height <= maxHeight);
  const pool = ok.length ? ok : [...variants].sort((a, b) => a.height - b.height).slice(0, 1);
  pool.sort((a, b) => b.height - a.height || b.fps - a.fps || b.bandwidth - a.bandwidth);
  return pool[0] ?? null;
}

export interface MediaSegmentRef {
  seq: number;
  url: string;
  durationMs: number;
  pdt: number | null;
}

export function parseMediaPlaylist(
  text: string,
  baseUrl: string,
): { segments: MediaSegmentRef[]; ended: boolean; targetDurationMs: number } {
  const lines = text.split(/\r?\n/);
  let seq = 0;
  let pdt: number | null = null;
  let dur = 0;
  let targetDurationMs = 2000;
  let ended = false;
  const segments: MediaSegmentRef[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(line.split(":")[1]) || 0;
    else if (line.startsWith("#EXT-X-TARGETDURATION:"))
      targetDurationMs = (Number(line.split(":")[1]) || 2) * 1000;
    else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      const t = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
      pdt = Number.isFinite(t) ? t : null;
    } else if (line.startsWith("#EXTINF:")) dur = parseFloat(line.slice(8)) * 1000;
    else if (line.startsWith("#EXT-X-ENDLIST")) ended = true;
    else if (!line.startsWith("#")) {
      segments.push({ seq, url: new URL(line, baseUrl).toString(), durationMs: dur || 2000, pdt });
      // PDT advances by duration when the next segment has no explicit tag.
      pdt = pdt !== null ? pdt + (dur || 2000) : null;
      seq++;
      dur = 0;
    }
  }
  return { segments, ended, targetDurationMs };
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: { "User-Agent": KICK_UA, Origin: "https://kick.com", Referer: "https://kick.com/" },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(t);
  }
}

interface RecorderEvents {
  segment: [BufferedSegment];
  needsRefresh: [string];
  ended: [];
  error: [string];
}

export interface RecorderOptions {
  dir: string;
  maxHeight: number;
  bufferMs: number;
  stallMs?: number;
}

export class HlsRecorder extends EventEmitter<RecorderEvents> {
  private masterUrl: string | null = null;
  private mediaUrl: string | null = null;
  private lastSeq = -1;
  private lastPdtEnd: number | null = null;
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private lastNewSegmentAt = Date.now();
  private refreshRequested = false;
  private consecutiveErrors = 0;
  readonly segments: BufferedSegment[] = [];
  private pins = new Map<string, { from: number; to: number }>();
  variant: Variant | null = null;
  fetched = 0;
  errors = 0;

  constructor(private readonly opts: RecorderOptions) {
    super();
  }

  setMasterUrl(url: string): void {
    this.masterUrl = url;
    this.mediaUrl = null; // re-resolve variant from the fresh master
    this.refreshRequested = false;
    this.lastNewSegmentAt = Date.now();
  }

  async start(): Promise<void> {
    if (this.running) return;
    await fs.mkdir(this.opts.dir, { recursive: true });
    this.running = true;
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loopPromise?.catch(() => {});
  }

  /** Keep segments overlapping [from, to] (content ms) on disk until unpinned. */
  pin(key: string, from: number, to: number): void {
    this.pins.set(key, { from, to });
  }
  unpin(key: string): void {
    this.pins.delete(key);
  }

  /** Content time of the newest buffered frame. */
  get edge(): number | null {
    const s = this.segments[this.segments.length - 1];
    return s ? s.start + s.durationMs : null;
  }

  /** Segments overlapping [from, to] (content ms), in order. */
  segmentsBetween(from: number, to: number): BufferedSegment[] {
    return this.segments.filter((s) => s.start + s.durationMs > from && s.start < to);
  }

  private async resolveMedia(): Promise<boolean> {
    if (!this.masterUrl) return false;
    const res = await fetchWithTimeout(this.masterUrl, 15_000);
    if (!res.ok) {
      this.requestRefresh(`master playlist HTTP ${res.status}`);
      return false;
    }
    const variants = parseMasterPlaylist(await res.text(), this.masterUrl);
    const v = pickVariant(variants, this.opts.maxHeight);
    if (!v) {
      this.requestRefresh("master playlist had no variants");
      return false;
    }
    if (!this.variant || this.variant.url !== v.url) {
      logger.info("hls variant selected", { name: v.name, height: v.height, fps: v.fps });
    }
    this.variant = v;
    this.mediaUrl = v.url;
    return true;
  }

  private requestRefresh(reason: string): void {
    if (this.refreshRequested) return;
    this.refreshRequested = true;
    this.mediaUrl = null;
    logger.warn("hls needs a fresh playback url", { reason });
    this.emit("needsRefresh", reason);
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let waitMs = 1_000;
      try {
        if (!this.mediaUrl) {
          if (!this.refreshRequested) await this.resolveMedia();
        } else {
          waitMs = await this.pollOnce();
        }
        this.consecutiveErrors = 0;
      } catch (e) {
        this.errors++;
        this.consecutiveErrors++;
        const msg = (e as Error).message;
        logger.warn("hls poll error", { cause: msg, consecutive: this.consecutiveErrors });
        this.emit("error", msg);
        if (this.consecutiveErrors >= 5) this.requestRefresh(`repeated errors: ${msg}`);
        waitMs = Math.min(1_000 * this.consecutiveErrors, 10_000);
      }
      if (this.mediaUrl && Date.now() - this.lastNewSegmentAt > (this.opts.stallMs ?? 30_000)) {
        this.requestRefresh("playlist stalled");
      }
      await this.prune();
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  private async pollOnce(): Promise<number> {
    const res = await fetchWithTimeout(this.mediaUrl!, 10_000);
    if (res.status === 403 || res.status === 404 || res.status === 410) {
      this.requestRefresh(`media playlist HTTP ${res.status}`);
      return 2_000;
    }
    if (!res.ok) throw new Error(`media playlist HTTP ${res.status}`);
    const { segments, ended, targetDurationMs } = parseMediaPlaylist(await res.text(), this.mediaUrl!);

    // First poll: start from the newest few segments, not the whole window.
    let fresh = segments.filter((s) => s.seq > this.lastSeq);
    if (this.lastSeq < 0) fresh = fresh.slice(-4);
    // Sequence reset (new broadcast / encoder restart) → accept the new range.
    if (fresh.length === 0 && segments.length && segments[segments.length - 1]!.seq < this.lastSeq - 50) {
      logger.warn("hls media sequence reset", { last: this.lastSeq });
      this.lastSeq = -1;
      fresh = segments.slice(-4);
    }

    for (const ref of fresh) {
      if (!this.running) break;
      await this.download(ref);
    }
    if (ended) {
      logger.info("hls playlist ended");
      this.emit("ended");
      this.mediaUrl = null;
      this.refreshRequested = true; // owner decides when to come back
      return 5_000;
    }
    return fresh.length ? Math.max(500, targetDurationMs / 2) : Math.max(500, targetDurationMs / 3);
  }

  private async download(ref: MediaSegmentRef): Promise<void> {
    let buf: Buffer | null = null;
    for (let attempt = 0; attempt < 3 && !buf; attempt++) {
      try {
        const res = await fetchWithTimeout(ref.url, 15_000);
        if (res.ok) buf = Buffer.from(await res.arrayBuffer());
        else if (res.status === 403) {
          this.requestRefresh(`segment HTTP 403`);
          return;
        }
      } catch {
        /* retry */
      }
    }
    this.lastSeq = Math.max(this.lastSeq, ref.seq);
    if (!buf || buf.length === 0) {
      this.errors++;
      logger.warn("hls segment download failed", { seq: ref.seq });
      return;
    }
    // Use PDT when present; otherwise continue from the previous segment end.
    const start = ref.pdt ?? this.lastPdtEnd ?? Date.now() - ref.durationMs;
    this.lastPdtEnd = start + ref.durationMs;
    const file = path.join(this.opts.dir, `${ref.seq}.ts`);
    await fs.writeFile(file, buf);
    const seg: BufferedSegment = {
      seq: ref.seq,
      start,
      durationMs: ref.durationMs,
      file,
      bytes: buf.length,
      fetchedAt: Date.now(),
    };
    this.segments.push(seg);
    this.fetched++;
    this.lastNewSegmentAt = Date.now();
    this.emit("segment", seg);
  }

  private async prune(): Promise<void> {
    const edge = this.edge;
    if (edge === null) return;
    const cutoff = edge - this.opts.bufferMs;
    while (this.segments.length && this.segments[0]!.start + this.segments[0]!.durationMs < cutoff) {
      const s = this.segments[0]!;
      const pinned = [...this.pins.values()].some((p) => s.start + s.durationMs > p.from && s.start < p.to);
      if (pinned) break;
      this.segments.shift();
      await fs.rm(s.file, { force: true }).catch(() => {});
    }
  }
}
