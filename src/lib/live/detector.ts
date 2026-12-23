import { randomUUID } from "node:crypto";
import { isReactionToken, type ChatTimeline, type ChatWindow } from "./chat-features";
import type { AudioTimeline, AudioFrame, MotionTimeline } from "./audio";
import type { DetectedMoment, MomentKind } from "./types";

/**
 * Entertainment-peak detector.
 *
 * Chat is the audience: on a big stream the strongest, most specific signal
 * that something entertaining just happened is a sudden wave of *reactions*
 * (laughing, hype, shock) from many distinct chatters, often in unison. Loud
 * audio alone is a weak signal on a react stream (videos, music, game sfx are
 * loud all the time), so audio only ever *boosts* a chat-confirmed moment and
 * helps place the peak and the clip boundaries — it cannot trigger a clip.
 *
 * Every signal is scored against a robust rolling baseline (median / MAD of
 * the last N minutes) so thresholds adapt to the streamer's normal chat speed
 * and mic level instead of being absolute numbers.
 *
 * Time bases: chat seconds are *receive* time; audio/video are *content* time.
 * A viewer sees content time C at roughly C + playerLatency and types a
 * reaction a couple of seconds later, so chat second R reflects content around
 * R - lag. `lagSec` is configurable and can be auto-calibrated.
 */

export interface DetectorOptions {
  /** Fused score (0-100) that always opens a candidate moment. */
  threshold: number;
  /**
   * Stream-relative trigger: a second that is in the top `relativeQuantile`
   * of this stream's recent fused scores also opens a moment, provided it
   * clears `relativeFloor`. This lets a quieter stream still yield its best
   * moments without letting ordinary chatter through.
   */
  relativeFloor: number;
  relativeQuantile: number;
  /** Seconds between content and the chat reacting to it. */
  lagSec: number;
  /** Context kept before the reaction onset (content seconds). */
  prerollSec: number;
  /** Max tail after the peak. */
  maxPostrollSec: number;
  minClipSec: number;
  maxClipSec: number;
  /** Baseline history length. */
  baselineSec: number;
  /** Seconds of history required before any detection (warm-up). */
  warmupSec: number;
}

export const DEFAULT_DETECTOR_OPTIONS: DetectorOptions = {
  // Tuned on a replay of 95 min of xQc's Kick stream (chat replay + VOD audio):
  // 50 keeps clear reaction waves (~8 clips/hour) and drops the weak tail.
  threshold: 50,
  relativeFloor: 38,
  relativeQuantile: 0.997,
  lagSec: 7,
  prerollSec: 14,
  maxPostrollSec: 12,
  minClipSec: 15,
  maxClipSec: 50,
  baselineSec: 900,
  warmupSec: 120,
};

const WIN = 5; // chat window (seconds)

/** Rolling robust statistics over a fixed-length history. */
export class RollingStat {
  private vals: number[] = [];
  private sorted: number[] | null = null;
  private cachedMad: number | null = null;
  constructor(private readonly max: number) {}
  push(v: number): void {
    this.vals.push(v);
    if (this.vals.length > this.max) this.vals.shift();
    this.sorted = null;
    this.cachedMad = null;
  }
  get size(): number {
    return this.vals.length;
  }
  private sortedVals(): number[] {
    if (!this.sorted) this.sorted = [...this.vals].sort((a, b) => a - b);
    return this.sorted;
  }
  quantile(q: number): number {
    const s = this.sortedVals();
    if (!s.length) return 0;
    const i = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
    return s[i]!;
  }
  median(): number {
    return this.quantile(0.5);
  }
  mad(): number {
    if (this.cachedMad === null) {
      const m = this.median();
      const dev = this.vals.map((v) => Math.abs(v - m)).sort((a, b) => a - b);
      this.cachedMad = dev.length ? dev[Math.floor((dev.length - 1) / 2)]! : 0;
    }
    return this.cachedMad;
  }
  /** Robust z: (v - median) / (1.4826·MAD + floor). */
  z(v: number, floor: number): number {
    return (v - this.median()) / (1.4826 * this.mad() + floor);
  }
}

export interface TickScore {
  t: number; // receive second
  chat: number;
  audio: number;
  fused: number;
  zUsers: number;
  zReact: number;
  unisonShare: number;
  reactShare: number;
  audioZ: number;
  videoZ: number;
  users: number;
  react: number;
}

interface OpenEvent {
  threshold: number;
  onset: number; // receive second
  last: number;
  below: number;
  scores: TickScore[];
}

const sat = (x: number, k: number) => 100 * (1 - Math.exp(-Math.max(0, x) / k));

export class PeakDetector {
  private usersStat: RollingStat;
  private reactStat: RollingStat;
  private dbStat: RollingStat;
  private zcrStat: RollingStat;
  private dynStat: RollingStat;
  private motionStat: RollingStat;
  private shareStat: RollingStat;
  private fusedStat: RollingStat;
  private motionSeenUpTo = 0;
  private open: OpenEvent | null = null;
  private ticks = 0;
  private audioSeenUpTo = 0;
  readonly recent: TickScore[] = [];

  constructor(
    private readonly chat: ChatTimeline,
    private readonly audio: AudioTimeline,
    public opts: DetectorOptions = DEFAULT_DETECTOR_OPTIONS,
    private readonly motion: MotionTimeline | null = null,
  ) {
    this.motionStat = new RollingStat(opts.baselineSec);
    this.shareStat = new RollingStat(opts.baselineSec);
    // ~45 minutes of fused scores for the stream-relative trigger.
    this.fusedStat = new RollingStat(2700);
    this.usersStat = new RollingStat(opts.baselineSec);
    this.reactStat = new RollingStat(opts.baselineSec);
    this.dbStat = new RollingStat(opts.baselineSec);
    this.zcrStat = new RollingStat(opts.baselineSec);
    this.dynStat = new RollingStat(opts.baselineSec);
  }

  /** Seconds of baseline learning left before detection can fire. */
  get warmupLeftSec(): number {
    return Math.max(0, this.opts.warmupSec - this.ticks);
  }

  /** Feed newly available audio seconds into the audio baseline. */
  private updateAudioBaseline(): void {
    const edge = this.audio.edgeMs;
    if (edge === null) return;
    const upTo = Math.floor(edge / 1000) - 1;
    const from = Math.max(this.audioSeenUpTo + 1, upTo - 30);
    for (const s of this.audio.seconds(from, upTo)) {
      if (s.rmsDb < -70) continue; // silence/dropout shouldn't drag the baseline
      this.dbStat.push(s.rmsDb);
      this.zcrStat.push(s.zcr);
      this.dynStat.push(s.dynamics);
    }
    this.audioSeenUpTo = Math.max(this.audioSeenUpTo, upTo);
  }

  private updateMotionBaseline(): void {
    const edge = this.motion?.edgeMs;
    if (!this.motion || edge == null) return;
    const upTo = Math.floor(edge / 1000) - 1;
    const from = Math.max(this.motionSeenUpTo + 1, upTo - 30);
    for (const s of this.motion.seconds(from, upTo)) this.motionStat.push(s.motion);
    this.motionSeenUpTo = Math.max(this.motionSeenUpTo, upTo);
  }

  /** Visual activity around content second c: motion surge and/or rapid cuts. */
  videoScoreAt(c: number): { score: number; z: number } {
    if (!this.motion || this.motionStat.size < 60) return { score: 0, z: 0 };
    const secs = this.motion.seconds(c - 8, c + 2);
    let bestZ = 0;
    for (let i = 0; i < secs.length; i++) {
      const a = secs[i]!;
      const b = secs[i + 1] ?? a;
      const z = this.motionStat.z((a.motion + b.motion) / 2, 1) + 0.5 * (a.cuts + b.cuts);
      if (z > bestZ) bestZ = z;
    }
    return { score: sat(bestZ - 1.5, 3), z: bestZ };
  }

  /** Audio excitement around content second c (max over a short window). */
  audioScoreAt(c: number): { score: number; z: number; peakSec: number | null } {
    if (this.dbStat.size < 60) return { score: 0, z: 0, peakSec: null };
    const secs = this.audio.seconds(c - 8, c + 2);
    let bestZ = 0;
    let peakSec: number | null = null;
    for (let i = 0; i < secs.length; i++) {
      // 2-second mean so a single click/pop doesn't count.
      const a = secs[i]!;
      const b = secs[i + 1] ?? a;
      const db = (a.rmsDb + b.rmsDb) / 2;
      const zL = this.dbStat.z(db, 1.5);
      const zZ = this.zcrStat.z((a.zcr + b.zcr) / 2, 0.01);
      const zD = this.dynStat.z((a.dynamics + b.dynamics) / 2, 1);
      const z = 0.6 * zL + 0.2 * zZ + 0.2 * zD;
      if (z > bestZ) {
        bestZ = z;
        peakSec = a.t;
      }
    }
    return { score: sat(bestZ - 1, 2.5), z: bestZ, peakSec };
  }

  /** Score receive-second t. */
  score(t: number): TickScore & { w: ChatWindow } {
    const w = this.chat.window(t - WIN + 1, t);
    const react = w.reacting;
    const zUsers = this.usersStat.z(w.users, Math.sqrt(this.usersStat.median()) + 1);
    const zReact = this.reactStat.z(react, Math.sqrt(this.reactStat.median()) + 1);
    const reactShare = w.users ? react / w.users : 0;
    // How much more of chat is reacting than usual for this channel.
    const shareLift = Math.max(0, reactShare - this.shareStat.median());
    const unisonShare = w.users >= 4 ? w.unison / w.users : 0;

    // Reactions dominate; overall activity and unison corroborate. Small
    // absolute counts are discounted so 3 people typing LUL at 4am don't fire.
    // Participation also matters: a "wave" of 7 chatters is a weak sample.
    const mass = Math.min(1, react / 6) * Math.min(1, 0.4 + w.users / 16);
    const raw =
      mass * (0.55 * Math.max(0, zReact) + 0.25 * Math.max(0, zUsers) + 3 * shareLift + 3 * unisonShare);
    const chat = sat(raw - 1, 4);

    const a = this.audioScoreAt(t - Math.round(this.opts.lagSec));
    const v = this.videoScoreAt(t - Math.round(this.opts.lagSec));
    // Audio/visual excitement boosts only a chat-confirmed reaction; it can't
    // carry a weak one (a loud video or busy game scene alone isn't a moment).
    const boost = Math.max(a.score, 0.8 * v.score, 0.6 * a.score + 0.4 * v.score + 0.15 * Math.min(a.score, v.score));
    let fused = 0.8 * chat + 0.2 * boost * (chat >= 30 ? 1 : 0.25);
    fused = Math.min(100, fused);
    return {
      t,
      chat,
      audio: a.score,
      fused,
      zUsers,
      zReact,
      unisonShare,
      reactShare,
      audioZ: a.z,
      videoZ: v.z,
      users: w.users,
      react,
      w,
    };
  }

  /**
   * Advance to receive-second t (call once per second, for a second that is
   * complete). Returns a finished moment when a candidate closes.
   */
  tick(t: number): DetectedMoment | null {
    this.updateAudioBaseline();
    this.updateMotionBaseline();
    const s = this.score(t);
    const { w: _w, ...tickScore } = s;
    this.recent.push(tickScore);
    if (this.recent.length > 600) this.recent.shift();

    // Baselines learn from the window *before* scoring next time. Exclude open
    // events so a long reaction doesn't inflate its own baseline.
    if (!this.open) {
      this.usersStat.push(s.users);
      this.reactStat.push(s.react);
      if (s.users >= 3) this.shareStat.push(s.reactShare);
    }
    this.fusedStat.push(s.fused);
    this.ticks++;
    if (this.ticks < this.opts.warmupSec) return null;

    let th = this.opts.threshold;
    // Stream-relative bar (needs ~15 min of history to mean anything).
    if (this.fusedStat.size >= 900) {
      const rel = this.fusedStat.quantile(this.opts.relativeQuantile);
      th = Math.min(th, Math.max(this.opts.relativeFloor, rel));
    }
    if (!this.open) {
      if (s.fused >= th) this.open = { onset: t, last: t, below: 0, scores: [tickScore], threshold: th };
      return null;
    }
    th = this.open.threshold;
    const ev = this.open;
    ev.scores.push(tickScore);
    if (s.fused >= th * 0.6) {
      ev.last = t;
      ev.below = 0;
    } else ev.below++;
    if (ev.below >= 5 || t - ev.onset >= 40) {
      this.open = null;
      return this.finalize(ev);
    }
    return null;
  }

  private finalize(ev: OpenEvent): DetectedMoment | null {
    const lag = this.opts.lagSec;
    const peakTick = ev.scores.reduce((a, b) => (b.fused > a.fused ? b : a));
    // Count the reaction from a little before onset (chat starts rising before
    // it crosses the threshold) to the end of the event.
    const w = this.chat.window(ev.onset - 3, ev.last);
    const kind = classify(w);

    // Content-time anchors (ms).
    let peakC = (peakTick.t - lag) * 1000;
    const a = this.audioScoreAt(peakTick.t - Math.round(lag));
    if (a.peakSec !== null && a.z > 1.5) peakC = a.peakSec * 1000 + 500;
    const onsetC = (ev.onset - lag - 2) * 1000; // what chat reacted to began ~before

    let start = Math.min(onsetC, peakC) - this.opts.prerollSec * 1000;
    let end = Math.min((ev.last - lag + 3) * 1000, peakC + this.opts.maxPostrollSec * 1000);
    end = Math.max(end, peakC + 5_000);

    // Length limits: grow context before the peak first, trim tail first.
    const minMs = this.opts.minClipSec * 1000;
    const maxMs = this.opts.maxClipSec * 1000;
    if (end - start < minMs) start = end - minMs;
    if (end - start > maxMs) {
      end = Math.max(peakC + 5_000, start + maxMs);
      if (end - start > maxMs) start = end - maxMs;
    }

    // Snap to natural pauses so the clip doesn't start/stop mid-word.
    start = snapToPause(this.audio.framesBetween(start - 2500, start + 2500), start, "start");
    end = snapToPause(this.audio.framesBetween(end - 2000, end + 3000), end, "end");
    // A hard scene cut right next to a boundary is an even cleaner edit point.
    if (this.motion) {
      const cutNear = (from: number, to: number, target: number) =>
        this.motion!.between(from, to).filter((f) => f.cut).sort((x, y) => Math.abs(x.t - target) - Math.abs(y.t - target))[0];
      const cs = cutNear(start - 2000, start + 1500, start);
      if (cs) start = cs.t;
      const ce = cutNear(end - 1500, end + 2000, end);
      if (ce) end = ce.t - 100;
    }

    const score = Math.round(Math.min(100, 0.85 * peakTick.fused + 0.15 * Math.min(100, ev.scores.length * 8)));
    const topEmotes = w.emotes.slice(0, 5);
    const reason = describe(kind, w, peakTick, a.z);
    return {
      id: randomUUID(),
      kind,
      peakAt: Math.round(peakC),
      clipStart: Math.round(start),
      clipEnd: Math.round(end),
      score,
      signals: {
        fused: round(peakTick.fused),
        chat: round(peakTick.chat),
        audio: round(peakTick.audio),
        zReact: round(peakTick.zReact),
        zUsers: round(peakTick.zUsers),
        reactShare: round(peakTick.reactShare),
        unisonShare: round(peakTick.unisonShare),
        audioZ: round(a.z),
        videoZ: round(peakTick.videoZ),
        chatters: w.users,
        reacting: w.reacting,
        threshold: round(ev.threshold),
        durationSec: ev.last - ev.onset + 1,
        lagSec: lag,
      },
      reason,
      title: makeTitle(kind, w),
      chatSamples: pickSamples(w),
      topEmotes,
    };
  }
}

const round = (x: number) => Math.round(x * 100) / 100;

function classify(w: ChatWindow): MomentKind {
  const c: Array<[MomentKind, number]> = [
    ["funny", w.laugh],
    ["hype", w.hype],
    ["shock", w.shock * 1.1],
    ["cringe", w.cringe * 1.05],
    ["sad", w.sad * 1.2],
  ];
  c.sort((a, b) => b[1] - a[1]);
  return c[0]![1] >= Math.max(3, w.users * 0.15) ? c[0]![0] : "reaction";
}

const KIND_LABEL: Record<MomentKind, string> = {
  funny: "Chat loses it",
  hype: "Huge hype moment",
  shock: "Chat can't believe it",
  cringe: "Chat can't handle this",
  sad: "Rough moment",
  reaction: "Big chat reaction",
};

const STOP = new Set(
  ("the a an and or but so to of in on at for with is are was were be been it its this that these those i you he she " +
    "they we me my your his her our their just like what when why how who im its dont cant wont not no yes do does did " +
    "have has had get got go going can will would should could all any some very really too more most there here then " +
    "than if about from up out as by an oh ok okay lol bro chat xqc guys man dude yeah yea ya u ur he's that's it's").split(" "),
);

function contentWords(text: string): string[] {
  return text
    .split(/\s+/)
    .filter((w) => w && !isReactionToken(w))
    .map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((w) => w.length >= 2 && !STOP.has(w) && !/^(.)\1*$/.test(w));
}

/**
 * Title from what chat said about the moment: the line whose descriptive
 * words (not emotes/reactions/stopwords) are echoed by the most other
 * messages — e.g. "5 FPS" or "he fell off the map". Falls back to a
 * meaningful unison line, then to the dominant emote.
 */
export function makeTitle(kind: MomentKind, w: ChatWindow): string {
  const label = KIND_LABEL[kind];
  const msgs = [...new Set(w.samples.map((m) => m.trim()))].filter((m) => m.length >= 3 && m.length <= 70);
  const df = new Map<string, number>();
  const words = msgs.map((m) => [...new Set(contentWords(m))]);
  for (const ws of words) for (const x of ws) df.set(x, (df.get(x) ?? 0) + 1);
  // Pass 1: lines whose words others echo (strong consensus about the moment).
  // Pass 2: echoed at least once. Pass 3: the most descriptive single line.
  const pick = (minShared: number) => {
    let best: { text: string; score: number } | null = null;
    msgs.forEach((m, i) => {
      const ws = words[i]!;
      if (!ws.length || ws.length > 9) return;
      const shared = ws.reduce((a, x) => a + Math.min(4, (df.get(x) ?? 1) - 1), 0);
      if (shared < minShared) return;
      const score = shared / (1 + 0.12 * ws.length) + (ws.length >= 2 ? 0.5 : 0) + (minShared === 0 ? ws.length * 0.2 : 0);
      if (!best || score > best.score) best = { text: m, score };
    });
    return best as { text: string; score: number } | null;
  };
  const best = pick(2) ?? pick(1) ?? (msgs.length >= 5 ? pick(0) : null);
  const clean = (t: string) => {
    // Drop leading/trailing emotes & reaction tokens ("DAD SEGMENT collectiblesW").
    const toks = t.replace(/\s+/g, " ").trim().split(" ");
    while (toks.length > 1 && isReactionToken(toks[toks.length - 1]!)) toks.pop();
    while (toks.length > 1 && isReactionToken(toks[0]!)) toks.shift();
    const s = toks.join(" ");
    return s.length > 48 ? `${s.slice(0, 46)}…` : s;
  };
  if (best) return `${label}: "${clean(best.text)}"`;
  const line = w.topNorms.find((n) => n.users >= 3 && contentWords(n.text).length >= 1);
  if (line) return `${label}: "${clean(line.text)}"`;
  const emote = w.emotes[0];
  return emote ? `${label} (${emote.name} ×${emote.count})` : label;
}

function describe(kind: MomentKind, w: ChatWindow, t: TickScore, audioZ: number): string {
  const parts = [
    `${w.users} chatters in the reaction window, ${Math.round((w.reacting / Math.max(1, w.users)) * 100)}% reacting`,
    `reactions ${t.zReact.toFixed(1)}σ above baseline`,
  ];
  if (t.unisonShare >= 0.15 && w.unisonText) parts.push(`chat in unison: "${w.unisonText}" ×${w.unison}`);
  if (audioZ > 1.5) parts.push(`stream audio spiked (${audioZ.toFixed(1)}σ)`);
  parts.push(`kind: ${kind}`);
  return parts.join("; ");
}

function pickSamples(w: ChatWindow): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of w.samples) {
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Move a boundary to the quietest ~400ms stretch nearby (a breath / pause).
 * For starts we prefer slightly earlier points (more context); for ends,
 * slightly later ones (let the reaction land).
 */
export function snapToPause(frames: AudioFrame[], target: number, which: "start" | "end"): number {
  if (frames.length < 10) return target;
  const span = 8; // 8 × 50ms = 400ms
  let best = target;
  let bestCost = Infinity;
  for (let i = 0; i + span <= frames.length; i++) {
    let sum = 0;
    for (let j = i; j < i + span; j++) sum += frames[j]!.db;
    const mean = sum / span;
    const mid = frames[i + span / 2]!.t;
    const dist = (mid - target) / 1000;
    const bias = which === "start" ? (dist > 0 ? 1.5 : 0.8) : dist < 0 ? 1.5 : 0.8;
    const cost = mean + Math.abs(dist) * bias * 2; // dB + small distance penalty
    if (cost < bestCost) {
      bestCost = cost;
      best = mid;
    }
  }
  return best;
}
