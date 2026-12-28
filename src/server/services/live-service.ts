import { notesPath } from "@/lib/video/notes";
import { spawn } from "node:child_process";
import { promises as fs, openSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config";
import { errors } from "@/lib/errors";
import { getStorage } from "@/lib/storage";
import { parseKickChannel } from "@/lib/live/kick";
import { startLiveVerticalRender } from "@/lib/live/vertical";

/** A session is "alive" while its monitor keeps heart-beating. */
const ALIVE_MS = 20_000;

function isAlive(s: { heartbeatAt: Date; endedAt: Date | null }) {
  return !s.endedAt && Date.now() - s.heartbeatAt.getTime() < ALIVE_MS;
}

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

type ClipRow = Awaited<ReturnType<typeof prisma.liveClip.findMany>>[number];

function clipDto(c: ClipRow) {
  return {
    id: c.id,
    sessionId: c.sessionId,
    kind: c.kind,
    title: c.title,
    reason: c.reason,
    score: c.score,
    peakAt: c.peakAt.toISOString(),
    startAt: c.startAt.toISOString(),
    endAt: c.endAt.toISOString(),
    durationSec: c.durationSec,
    signals: parseJson<Record<string, unknown>>(c.signals, {}),
    chatSample: parseJson<string[]>(c.chatSample, []),
    status: c.status,
    error: c.error,
    storagePath: c.storagePath,
    thumbPath: c.thumbPath,
    verticalPath: c.verticalPath,
    verticalStatus: c.verticalStatus,
    starred: c.starred,
    createdAt: c.createdAt.toISOString(),
  };
}

export type LiveClipDto = ReturnType<typeof clipDto>;

export async function listSessions() {
  const rows = await prisma.liveSession.findMany({
    orderBy: { startedAt: "desc" },
    take: 30,
    include: { _count: { select: { clips: true } } },
  });
  return rows.map((s) => ({
    id: s.id,
    channel: s.channel,
    streamTitle: s.streamTitle,
    status: isAlive(s) ? s.status : s.endedAt ? "stopped" : "dead",
    alive: isAlive(s),
    startedAt: s.startedAt.toISOString(),
    endedAt: s.endedAt?.toISOString() ?? null,
    heartbeatAt: s.heartbeatAt.toISOString(),
    error: s.error,
    stats: parseJson<Record<string, unknown> | null>(s.stats, null),
    clipCount: s._count.clips,
  }));
}

export async function getSession(id: string) {
  const s = await prisma.liveSession.findUnique({
    where: { id },
    include: { clips: { orderBy: { peakAt: "desc" } } },
  });
  if (!s) throw errors.notFound("Live session not found.");
  return {
    id: s.id,
    channel: s.channel,
    streamTitle: s.streamTitle,
    status: isAlive(s) ? s.status : s.endedAt ? "stopped" : "dead",
    alive: isAlive(s),
    startedAt: s.startedAt.toISOString(),
    endedAt: s.endedAt?.toISOString() ?? null,
    error: s.error,
    stats: parseJson<Record<string, unknown> | null>(s.stats, null),
    clips: s.clips.map(clipDto),
  };
}

/** Spawn a detached monitor process for a channel. */
export async function startMonitor(input: string) {
  const channel = parseKickChannel(input);
  if (!channel) throw errors.validation("Enter a Kick channel name or URL (e.g. kick.com/xqc).");
  const running = await prisma.liveSession.findFirst({
    where: { channel, endedAt: null },
    orderBy: { startedAt: "desc" },
  });
  if (running && isAlive(running)) return { sessionId: running.id, alreadyRunning: true };

  const root = process.cwd();
  const logDir = path.join(config.storage.path, "live-logs");
  await fs.mkdir(logDir, { recursive: true });
  const out = openSync(path.join(logDir, `monitor-${channel}.log`), "a");
  const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
  // The supervisor restarts the monitor if it ever crashes.
  const child = spawn(process.execPath, [tsxCli, "scripts/live-supervisor.ts", channel], {
    cwd: root,
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  child.unref();

  // Wait briefly for the session row so the UI can follow it immediately.
  const since = new Date(Date.now() - 2_000);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const s = await prisma.liveSession.findFirst({
      where: { channel, startedAt: { gte: since } },
      orderBy: { startedAt: "desc" },
    });
    if (s) return { sessionId: s.id, alreadyRunning: false };
    if (child.exitCode !== null) break;
  }
  throw errors.internal("The live monitor failed to start. Check storage/live-logs for details.");
}

/** Ask a monitor to stop gracefully (it polls this flag every few seconds). */
export async function stopMonitor(id: string) {
  const s = await prisma.liveSession.findUnique({ where: { id } });
  if (!s) throw errors.notFound("Live session not found.");
  if (!isAlive(s)) {
    await prisma.liveSession.update({
      where: { id },
      data: { status: "stopped", endedAt: s.endedAt ?? new Date() },
    });
    return { stopped: true };
  }
  await prisma.liveSession.update({ where: { id }, data: { status: "stopping" } });
  return { stopped: false, requested: true };
}

export async function renderVertical(clipId: string) {
  const c = await prisma.liveClip.findUnique({ where: { id: clipId } });
  if (!c) throw errors.notFound("Clip not found.");
  if (c.status !== "ready") throw errors.validation("This clip isn't ready yet.");
  await startLiveVerticalRender(clipId);
  return { id: clipId, verticalStatus: "rendering" };
}

export async function updateClip(clipId: string, patch: { starred?: boolean; title?: string }) {
  const c = await prisma.liveClip.update({ where: { id: clipId }, data: patch }).catch(() => null);
  if (!c) throw errors.notFound("Clip not found.");
  return clipDto(c);
}

export async function deleteClip(clipId: string) {
  const c = await prisma.liveClip.findUnique({ where: { id: clipId } });
  if (!c) throw errors.notFound("Clip not found.");
  const storage = getStorage();
  const notes = c.storagePath ? [notesPath(c.storagePath, "speech"), notesPath(c.storagePath, "screen")] : [];
  const files = [c.storagePath, c.thumbPath, c.verticalPath, ...notes];
  for (const k of files) if (k) await storage.delete(k).catch(() => {});
  await prisma.liveClip.delete({ where: { id: clipId } });
  return { deleted: true };
}
