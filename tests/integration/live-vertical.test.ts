import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { config } from "@/lib/config";
import { prisma } from "@/lib/db";
import { startRender } from "@/lib/jobs/manager";
import { onServerStart } from "@/lib/jobs/startup";
import { LiveMonitor } from "@/lib/live/monitor";
import { liveVerticalRendersDone, startLiveVerticalRender } from "@/lib/live/vertical";
import { deleteClip, renderVertical } from "@/server/services/live-service";
import { analyze, clipsOf } from "./support/app";

/** The real renderer, counting how many run at the same time. */
const renders = vi.hoisted(() => ({ now: 0, most: 0, total: 0 }));
vi.mock("@/lib/video/render", async (original) => {
  const real = await original<typeof import("@/lib/video/render")>();
  return {
    ...real,
    renderClip: async (params: Parameters<typeof real.renderClip>[0]) => {
      renders.total++;
      renders.most = Math.max(renders.most, ++renders.now);
      try {
        await real.renderClip({ ...params, end: Math.min(params.end, params.start + 2) });
      } finally {
        renders.now--;
      }
    },
  };
});

const stored = (key: string) => path.join(process.env.STORAGE_PATH!, key);
const status = async (id: string) =>
  (await prisma.liveClip.findUniqueOrThrow({ where: { id } })).verticalStatus;

let sessionId: string;
let dir: string;
beforeAll(async () => {
  sessionId = (await prisma.liveSession.create({ data: { channel: "c", status: "live" } })).id;
  dir = `projects/live/${sessionId}`;
  mkdirSync(stored(dir), { recursive: true });
});
beforeEach(() => void Object.assign(renders, { now: 0, most: 0, total: 0 }));

/** A clip the monitor has already saved. */
async function savedClip(data: { verticalStatus?: string } = {}) {
  const now = new Date();
  const clip = await prisma.liveClip.create({
    data: {
      sessionId, kind: "hype", title: "T", reason: "r", score: 70, peakAt: now, startAt: now, endAt: now,
      durationSec: 60, signals: "{}", chatSample: "[]", status: "ready", ...data,
    },
  });
  const storagePath = `${dir}/${clip.id}.mp4`;
  copyFileSync(process.env.FAKE_YTDLP_VIDEO!, stored(storagePath));
  return prisma.liveClip.update({ where: { id: clip.id }, data: { storagePath } });
}

describe("many vertical reels at once", () => {
  it("shares the render limit with ordinary clips, and finishes them all", async () => {
    const project = await analyze("goodcaptns1");
    const clips = clipsOf(project.id);
    const ordinary = await Promise.all([1, 2, 3].map((i) => clips.create({ startSec: i, endSec: i + 3 })));
    const live = await Promise.all([1, 2, 3, 4, 5].map(() => savedClip()));

    ordinary.forEach((c) => startRender(c.id));
    await Promise.all(live.map((c) => renderVertical(c.id)));
    // The ones still waiting already show as being worked on.
    for (const c of live) expect(await status(c.id)).toBe("rendering");

    await liveVerticalRendersDone();
    for (const c of ordinary) expect((await clips.settled(c.id)).status).toBe("completed");
    for (const c of live) expect(await status(c.id)).toBe("ready");
    expect(renders).toMatchObject({ most: 2, total: 8 });
  });

  it("renders a clip once however often it is asked for", async () => {
    const { id } = await savedClip();
    await Promise.all([renderVertical(id), renderVertical(id), renderVertical(id)]);
    await liveVerticalRendersDone();
    expect(await status(id)).toBe("ready");
    expect(renders.total).toBe(1);
  });
});

describe("after the server was killed during a vertical render", () => {
  it("resumes it on the next start", async () => {
    const stuck = await savedClip({ verticalStatus: "rendering" });
    const idle = await savedClip();
    await onServerStart();
    await liveVerticalRendersDone();
    const clip = await prisma.liveClip.findUniqueOrThrow({ where: { id: stuck.id } });
    expect(clip.verticalStatus).toBe("ready");
    expect(existsSync(stored(clip.verticalPath!))).toBe(true);
    expect(await status(idle.id)).toBeNull(); // never asked for
  });

  it("offers a retry when the clip's file is gone", async () => {
    const { id } = await savedClip({ verticalStatus: "rendering" });
    await prisma.liveClip.update({ where: { id }, data: { storagePath: `${dir}/gone.mp4` } });
    await onServerStart();
    await liveVerticalRendersDone();
    expect(await status(id)).toBe("failed");
  });

  it("leaves renders of this process alone", async () => {
    const { id } = await savedClip();
    await startLiveVerticalRender(id);
    await onServerStart();
    await liveVerticalRendersDone();
    expect(renders.total).toBe(1);
  });
});

it("deleting a clip while its reel renders leaves no files behind", async () => {
  const { id } = await savedClip();
  await renderVertical(id);
  await vi.waitUntil(() => renders.now === 1);
  await deleteClip(id);
  await liveVerticalRendersDone();
  expect(readdirSync(stored(dir)).filter((f) => f.startsWith(id))).toEqual([]);
});

it("the monitor finishes automatic reels before it exits", async () => {
  const live = config.live as { autoVertical: boolean };
  live.autoVertical = true;
  try {
    const { id } = await savedClip();
    const monitor = new LiveMonitor({ channel: "c" });
    Object.assign(monitor, { sessionId });
    await startLiveVerticalRender(id);
    void monitor.stop("test");
    await monitor.wait();
    expect(await status(id)).toBe("ready");
  } finally {
    live.autoVertical = false;
  }
});
