import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, it, expect, vi } from "vitest";
import { prisma } from "@/lib/db";
import { decodePcm, decodeSegment } from "@/lib/live/audio";
import { LiveMonitor } from "@/lib/live/monitor";
import type { BufferedSegment, DetectedMoment } from "@/lib/live/types";
import { getStorage } from "@/lib/storage";
import { FFMPEG_PATH } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import { deleteClip, renderVertical } from "@/server/services/live-service";
import { until } from "./support/app";

/**
 * From "a moment was detected" to files on disk, with the footage already in the
 * buffer. Nothing here contacts Kick: that only happens in LiveMonitor.start().
 */
const T0 = Date.UTC(2026, 11, 16, 20, 0, 0);
const storageRoot = process.env.STORAGE_PATH!;
const cutsDir = path.join(storageRoot, ".live", "somechannel", "cuts");
const stored = (key: string) => path.join(storageRoot, key);

/** The parts of the monitor a detected moment goes through. */
interface Internals {
  sessionId: string;
  recorder: { segmentsBetween(from: number, to: number): BufferedSegment[] };
  saveClip(m: DetectedMoment): Promise<void>;
}
let monitor: Internals;
let segments: BufferedSegment[];

beforeAll(async () => {
  const dir = path.join(storageRoot, ".live", "somechannel", "segments");
  await mkdir(dir, { recursive: true });
  execFileSync(FFMPEG_PATH, [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "60", "-c:a", "aac",
    "-f", "segment", "-segment_time", "2", path.join(dir, "%03d.ts"),
  ]);
  segments = readdirSync(dir).sort().map((name, i): BufferedSegment => {
    const file = path.join(dir, name);
    return { seq: i, start: T0 + i * 2000, durationMs: 2000, file, bytes: statSync(file).size, fetchedAt: T0 };
  });
  const session = await prisma.liveSession.create({ data: { channel: "somechannel", status: "live" } });
  monitor = new LiveMonitor({ channel: "somechannel" }) as unknown as Internals;
  monitor.sessionId = session.id;
  monitor.recorder.segmentsBetween = (from, to) =>
    segments.filter((s) => s.start < to && s.start + s.durationMs > from);
});

/** Save one moment and return its row. */
async function save(title: string) {
  await monitor.saveClip({
    id: title, kind: "funny", title, reason: "Chat laughed", score: 80, signals: {}, topEmotes: [], chatSamples: [],
    peakAt: T0 + 12_000, clipStart: T0 + 3_000, clipEnd: T0 + 19_000,
  });
  return prisma.liveClip.findFirstOrThrow({ where: { title } });
}

describe("a downloaded segment", () => {
  // These segments carry a service name, which used to crash ffmpeg on Linux.
  it("is decoded into sound and motion frames", async () => {
    const { pcm, gray } = await decodeSegment(segments[1]!.file);
    expect(pcm.length / 16_000).toBeCloseTo(2, 0);
    expect(gray.length / (64 * 36)).toBeGreaterThanOrEqual(9); // 5 per second
    expect((await decodePcm(segments[1]!.file)).length).toBe(pcm.length);
  });
});

describe("a detected moment", () => {
  it("becomes a stored clip and thumbnail, leaving no work files behind", async () => {
    const clip = await save("Chat loses it");
    expect(clip).toMatchObject({ status: "ready", error: null });
    expect(clip.storagePath).toBe(`projects/live/${clip.sessionId}/${clip.id}.mp4`);
    expect(clip.thumbPath).toBe(`projects/live/${clip.sessionId}/${clip.id}.jpg`);
    expect((await probeVideo(stored(clip.storagePath!))).durationSec).toBeCloseTo(16, 0);
    expect(statSync(stored(clip.thumbPath!)).size).toBeGreaterThan(0);
    expect(readdirSync(cutsDir)).toEqual([]);
  });

  it("is marked failed when it can't be stored, also leaving nothing behind", async () => {
    const spy = vi.spyOn(getStorage(), "saveFile").mockRejectedValue(new Error("disk full"));
    const clip = await save("Unlucky");
    spy.mockRestore();
    expect(clip).toMatchObject({ status: "failed", error: "disk full", storagePath: null });
    expect(readdirSync(cutsDir)).toEqual([]);
  });

  it("can be made into a vertical reel, and deleting it removes every file", async () => {
    const { id } = await save('Chat loses it: "NO SHOT he actually did that 😭😭 KEKW"');
    await renderVertical(id);
    const clip = await until(
      () => prisma.liveClip.findUniqueOrThrow({ where: { id } }),
      (c) => c.verticalStatus === "ready" || c.verticalStatus === "failed",
    );
    expect(clip.verticalStatus).toBe("ready");
    expect(await probeVideo(stored(clip.verticalPath!))).toMatchObject({ width: 1080, height: 1920 });

    await deleteClip(id);
    for (const key of [clip.storagePath, clip.thumbPath, clip.verticalPath]) {
      expect(existsSync(stored(key!)), key!).toBe(false);
    }
  });
});
