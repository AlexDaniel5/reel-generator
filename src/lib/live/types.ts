/* Shared types for the live-stream monitor. All times are wall-clock epoch
 * milliseconds unless a name says otherwise. "Content time" means the
 * PROGRAM-DATE-TIME of the stream: the moment the broadcaster's frame was
 * produced. Chat and audio are both mapped onto content time. */

export interface ChannelInfo {
  slug: string;
  channelId: number;
  chatroomId: number;
  isLive: boolean;
  playbackUrl: string | null;
  title: string;
  category: string | null;
  viewers: number;
  livestreamId: number | null;
}

export interface ChatMessage {
  id: string;
  /** Local receive time (epoch ms) — more precise than the server's 1s stamp. */
  receivedAt: number;
  userId: number;
  username: string;
  content: string;
  /** Emote names referenced via Kick's `[emote:id:name]` syntax. */
  emotes: string[];
  isSubscriber: boolean;
}

/** One HLS media segment held in the rolling buffer. */
export interface BufferedSegment {
  seq: number;
  /** Content time of the first frame (from EXT-X-PROGRAM-DATE-TIME), epoch ms. */
  start: number;
  durationMs: number;
  file: string;
  bytes: number;
  /** Local time the segment finished downloading. */
  fetchedAt: number;
}

/** Per-second chat features, keyed to receive-time seconds. */
export interface ChatSecond {
  t: number; // epoch second (receive time)
  msgs: number;
  users: number;
  laugh: number;
  hype: number;
  shock: number;
  cringe: number;
  sad: number;
  caps: number;
  /** Size of the largest group of near-identical messages (chat "in unison"). */
  unison: number;
  /** Representative message texts (capped). */
  samples: string[];
}

/** Per-second audio features, keyed to content-time seconds. */
export interface AudioSecond {
  t: number; // epoch second (content time)
  rmsDb: number; // mean loudness
  peakDb: number; // loudest 50ms frame
  /** Zero-crossing rate — a cheap brightness proxy (shouting/laughing is bright). */
  zcr: number;
  /** Loudness variability (onsets / bursty speech) — stdev of 50ms frame dB. */
  dynamics: number;
}

export type MomentKind = "funny" | "hype" | "shock" | "cringe" | "sad" | "reaction";

export interface DetectedMoment {
  id: string;
  kind: MomentKind;
  /** Content time of the peak (what the viewer reacted to). */
  peakAt: number;
  /** Proposed clip span in content time. */
  clipStart: number;
  clipEnd: number;
  score: number; // 0-100
  /** Per-signal breakdown for transparency/debugging. */
  signals: Record<string, number>;
  reason: string;
  title: string;
  chatSamples: string[];
  topEmotes: Array<{ name: string; count: number }>;
}

export interface MonitorStats {
  state: "starting" | "live" | "offline" | "reconnecting" | "stopped" | "error";
  channel: string;
  streamTitle: string;
  category: string | null;
  viewers: number;
  bufferedSec: number;
  segmentsFetched: number;
  segmentErrors: number;
  chatConnected: boolean;
  chatRate: number; // msgs/sec over the last 10s
  chatBaseline: number;
  audioDb: number | null;
  excitement: number; // current fused score 0-100
  warmupLeftSec: number;
  lastSegmentAt: number | null;
  latencySec: number | null; // wall clock - content time of buffer edge
  momentsDetected: number;
  clipsSaved: number;
  lastError: string | null;
  updatedAt: number;
}
