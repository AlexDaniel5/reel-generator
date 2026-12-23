import { describe, expect, it } from "vitest";
import { parseKickChannel } from "./kick";
import { parseMasterPlaylist, parseMediaPlaylist, pickVariant } from "./hls";
import { parseEmotes } from "./chat";
import { ChatTimeline, normalizeForUnison, tagMessage } from "./chat-features";
import { AudioTimeline, type AudioFrame } from "./audio";
import { PeakDetector, DEFAULT_DETECTOR_OPTIONS, snapToPause, RollingStat } from "./detector";
import type { ChatMessage } from "./types";

describe("parseKickChannel", () => {
  it("accepts slugs and URLs", () => {
    expect(parseKickChannel("xqc")).toBe("xqc");
    expect(parseKickChannel("https://kick.com/xqc")).toBe("xqc");
    expect(parseKickChannel("kick.com/XQC?foo=1")).toBe("xqc");
    expect(parseKickChannel("https://twitch.tv/xqc")).toBeNull();
    expect(parseKickChannel("")).toBeNull();
  });
});

describe("HLS parsing", () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=8548915,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",VIDEO="chunked",FRAME-RATE=60.000
https://cdn.example/1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720,VIDEO="720p60",FRAME-RATE=60.000
https://cdn.example/720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480,VIDEO="480p30",FRAME-RATE=30.000
480.m3u8`;

  it("parses variants and resolves relative URIs", () => {
    const v = parseMasterPlaylist(master, "https://cdn.example/master.m3u8");
    expect(v).toHaveLength(3);
    expect(v[2]!.url).toBe("https://cdn.example/480.m3u8");
  });

  it("picks the best variant under the height cap", () => {
    const v = parseMasterPlaylist(master, "https://cdn.example/master.m3u8");
    expect(pickVariant(v, 720)!.name).toBe("720p60");
    expect(pickVariant(v, 1080)!.name).toBe("chunked");
    expect(pickVariant(v, 100)!.name).toBe("480p30"); // nothing fits → smallest
  });

  it("tracks sequence numbers and program-date-time", () => {
    const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:20275
#EXT-X-PROGRAM-DATE-TIME:2026-12-16T08:45:15.747Z
#EXTINF:2.000,live
seg1.ts
#EXTINF:2.000,live
seg2.ts
#EXT-X-PROGRAM-DATE-TIME:2026-12-16T08:45:19.800Z
#EXTINF:2.000,live
seg3.ts`;
    const { segments, ended } = parseMediaPlaylist(media, "https://cdn.example/x/media.m3u8");
    expect(ended).toBe(false);
    expect(segments.map((s) => s.seq)).toEqual([20275, 20276, 20277]);
    const t0 = Date.parse("2026-12-16T08:45:15.747Z");
    expect(segments[0]!.pdt).toBe(t0);
    expect(segments[1]!.pdt).toBe(t0 + 2000); // inferred
    expect(segments[2]!.pdt).toBe(Date.parse("2026-12-16T08:45:19.800Z")); // explicit wins
    expect(segments[0]!.url).toBe("https://cdn.example/x/seg1.ts");
  });

  it("detects the end of a stream", () => {
    expect(parseMediaPlaylist("#EXTM3U\n#EXT-X-ENDLIST\n", "https://a/b").ended).toBe(true);
  });
});

describe("chat features", () => {
  it("extracts Kick emotes", () => {
    const r = parseEmotes("THE FINGERS THATS CRAZY [emote:37226:KEKW]");
    expect(r.emotes).toEqual(["KEKW"]);
    expect(r.text).toBe("THE FINGERS THATS CRAZY KEKW");
  });

  it("tags reactions", () => {
    expect(tagMessage({ content: "KEKW", emotes: ["KEKW"] }).laugh).toBe(true);
    expect(tagMessage({ content: "LMAOOO", emotes: [] }).laugh).toBe(true);
    expect(tagMessage({ content: "WHAT", emotes: [] }).shock).toBe(true);
    expect(tagMessage({ content: "PogU", emotes: ["PogU"] }).hype).toBe(true);
    expect(tagMessage({ content: "what time is the stream tomorrow", emotes: [] }).laugh).toBe(false);
  });

  it("reduces prefixed Kick emotes to their core", () => {
    expect(tagMessage({ content: "collectiblesICANT", emotes: ["collectiblesICANT"] }).laugh).toBe(true);
    expect(tagMessage({ content: "collectiblesGoldenKEKW", emotes: ["collectiblesGoldenKEKW"] }).laugh).toBe(true);
    expect(tagMessage({ content: "deenthegreatW", emotes: ["deenthegreatW"] }).hype).toBe(true);
    expect(tagMessage({ content: "collectiblesL", emotes: ["collectiblesL"] }).cringe).toBe(true);
    expect(tagMessage({ content: "kkHuh", emotes: [] }).shock).toBe(true);
  });

  it("matches stretched spellings and cringe phrases", () => {
    expect(tagMessage({ content: "LMAOOOOO", emotes: [] }).laugh).toBe(true);
    expect(tagMessage({ content: "ngl the fight scene corny", emotes: [] }).cringe).toBe(true);
    expect(tagMessage({ content: "WeirdChamp WeirdChamp", emotes: [] }).cringe).toBe(true);
    expect(tagMessage({ content: "HELL NAH", emotes: [] }).shock).toBe(true);
    expect(tagMessage({ content: "is the stream on tomorrow", emotes: [] })).toMatchObject({
      laugh: false, hype: false, shock: false, cringe: false, sad: false,
    });
  });

  it("normalises repeated copypasta for unison counting", () => {
    expect(normalizeForUnison("KEKW KEKW KEKW")).toBe("kekw");
    expect(normalizeForUnison("I ENJOYED MY SAY xqcLK I ENJOYED MY SAY xqcLK")).toBe(
      normalizeForUnison("I ENJOYED MY SAY xqcLK"),
    );
  });

  it("counts unique users, not spam", () => {
    const tl = new ChatTimeline(600);
    for (let i = 0; i < 20; i++) tl.add(msg(1000_000, 7, "KEKW"));
    const w = tl.window(1000, 1000);
    expect(w.msgs).toBe(20);
    expect(w.users).toBe(1);
    expect(w.laugh).toBe(1);
  });
});

describe("RollingStat", () => {
  it("computes robust z", () => {
    const s = new RollingStat(100);
    for (let i = 0; i < 50; i++) s.push(10 + (i % 3));
    expect(s.median()).toBe(11);
    expect(s.z(30, 1)).toBeGreaterThan(5);
  });
});

describe("snapToPause", () => {
  it("moves a boundary into nearby silence", () => {
    const frames: AudioFrame[] = [];
    for (let i = 0; i < 100; i++) frames.push({ t: i * 50, db: i >= 30 && i < 40 ? -60 : -20, zcr: 0.1 });
    const snapped = snapToPause(frames, 2500, "start");
    expect(snapped).toBeGreaterThanOrEqual(1500);
    expect(snapped).toBeLessThan(2000);
  });
});

// ---- detector behaviour on synthetic streams --------------------------------

let mid = 0;
function msg(at: number, user: number, content: string, emotes: string[] = []): ChatMessage {
  return { id: String(mid++), receivedAt: at, userId: user, username: `u${user}`, content, emotes, isSubscriber: false };
}

/** Simulate `seconds` of stream; `chatAt(t)` / `audioAt(t)` describe each second. */
function simulate(
  seconds: number,
  chatAt: (t: number) => Array<[number, string]>,
  audioAt: (t: number) => number,
  t0 = 1_800_000_000,
) {
  const chat = new ChatTimeline(1200);
  const audio = new AudioTimeline(20 * 60_000);
  const det = new PeakDetector(chat, audio, { ...DEFAULT_DETECTOR_OPTIONS, warmupSec: 120 });
  const moments = [];
  for (let i = 0; i < seconds; i++) {
    const t = t0 + i;
    for (const [u, c] of chatAt(i)) chat.add(msg(t * 1000 + ((u * 37) % 1000), u, c, /kekw/i.test(c) ? ["KEKW"] : []));
    // audio arrives ~6s behind
    const frames: AudioFrame[] = [];
    const c = t - 6;
    for (let k = 0; k < 20; k++) frames.push({ t: c * 1000 + k * 50, db: audioAt(i - 6) + (k % 2 ? 1 : -1), zcr: 0.08 });
    audio.add(frames);
    const m = det.tick(t);
    if (m) moments.push({ ...m, at: i });
  }
  return moments;
}

const rng = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

describe("PeakDetector", () => {
  const chatter = ["hello", "lol nice", "what game is this", "xqcL", "true", "ok", "W", "bro", "same", "nah"];

  it("clips a burst of laughter from many chatters", () => {
    const r = rng(1);
    const moments = simulate(
      600,
      (i) => {
        const out: Array<[number, string]> = [];
        const n = 3 + Math.floor(r() * 3);
        for (let k = 0; k < n; k++) out.push([Math.floor(r() * 3000), chatter[Math.floor(r() * chatter.length)]!]);
        if (i >= 400 && i < 410) for (let k = 0; k < 25; k++) out.push([5000 + i * 40 + k, "KEKW KEKW"]);
        return out;
      },
      () => -25,
    );
    expect(moments).toHaveLength(1);
    const m = moments[0]!;
    expect(m.kind).toBe("funny");
    // Peak is placed before the chat reaction (chat lags content).
    const burstStart = (1_800_000_000 + 400) * 1000;
    expect(m.peakAt).toBeLessThan(burstStart + 10_000);
    expect(m.clipStart).toBeLessThan(burstStart - 10_000);
    expect(m.clipEnd - m.clipStart).toBeGreaterThanOrEqual(15_000);
    expect(m.clipEnd - m.clipStart).toBeLessThanOrEqual(50_000);
  });

  it("does not clip loud audio without a chat reaction", () => {
    const r = rng(2);
    const moments = simulate(
      600,
      () => {
        const out: Array<[number, string]> = [];
        const n = 3 + Math.floor(r() * 3);
        for (let k = 0; k < n; k++) out.push([Math.floor(r() * 3000), chatter[Math.floor(r() * chatter.length)]!]);
        return out;
      },
      (t) => (t >= 300 && t < 320 ? -3 : -28),
    );
    expect(moments).toHaveLength(0);
  });

  it("does not clip a steadily busy chat", () => {
    const r = rng(3);
    const moments = simulate(
      600,
      () => {
        const out: Array<[number, string]> = [];
        for (let k = 0; k < 20; k++) out.push([Math.floor(r() * 5000), r() < 0.3 ? "KEKW" : chatter[Math.floor(r() * chatter.length)]!]);
        return out;
      },
      () => -25,
    );
    expect(moments).toHaveLength(0);
  });
});

// ---- planner ------------------------------------------------------------------
import { ClipPlanner } from "./planner";
import type { DetectedMoment } from "./types";

function mk(start: number, end: number, score = 60): DetectedMoment {
  return {
    id: `m${start}`,
    kind: "funny",
    peakAt: end - 8000,
    clipStart: start,
    clipEnd: end,
    score,
    signals: {},
    reason: "",
    title: `t${start}`,
    chatSamples: [`s${start}`],
    topEmotes: [],
  };
}

describe("ClipPlanner", () => {
  it("merges a follow-up wave into one longer clip", () => {
    const p = new ClipPlanner({ mergeGapMs: 10_000, maxMergedMs: 60_000, holdMs: 15_000, maxPerHour: 12 });
    expect(p.offer(mk(0, 24_000, 60), 30_000).action).toBe("new");
    expect(p.offer(mk(27_000, 50_000, 70), 55_000).action).toBe("merged");
    const out = p.due(100_000, 100_000);
    expect(out).toHaveLength(1);
    expect(out[0]!.moment.clipStart).toBe(0);
    expect(out[0]!.moment.clipEnd).toBe(50_000);
    expect(out[0]!.moment.title).toBe("t27000"); // stronger wave's title
  });

  it("keeps only the stronger of two overlapping waves too long to merge", () => {
    const p = new ClipPlanner({ mergeGapMs: 10_000, maxMergedMs: 60_000, holdMs: 0, maxPerHour: 12 });
    p.offer(mk(0, 49_000, 64), 50_000);
    expect(p.offer(mk(40_000, 62_000, 28), 63_000).action).toBe("merged");
    const out = p.due(100_000, 100_000);
    expect(out).toHaveLength(1);
    expect(out[0]!.moment.score).toBe(64);
  });

  it("holds a clip until no merge has happened for holdMs", () => {
    const p = new ClipPlanner({ mergeGapMs: 10_000, maxMergedMs: 60_000, holdMs: 15_000, maxPerHour: 12 });
    p.offer(mk(0, 24_000), 30_000);
    expect(p.due(40_000, 40_000)).toHaveLength(0);
    expect(p.due(46_000, 46_000)).toHaveLength(1);
  });

  it("drops duplicates of a saved clip and enforces the hourly budget", () => {
    const p = new ClipPlanner({ mergeGapMs: 10_000, maxMergedMs: 60_000, holdMs: 0, maxPerHour: 2 });
    p.markSaved(0, 30_000, 60, 40_000);
    expect(p.offer(mk(5_000, 28_000), 50_000).action).toBe("duplicate");
    p.markSaved(100_000, 130_000, 60, 140_000);
    expect(p.offer(mk(500_000, 530_000, 62), 540_000).action).toBe("budget");
    expect(p.offer(mk(600_000, 630_000, 80), 640_000).action).toBe("new");
  });
});
