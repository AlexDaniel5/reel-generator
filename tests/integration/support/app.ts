import { readFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/db";
import { probeVideo } from "@/lib/video/metadata";
import { getClip } from "@/server/services/clip-service";
import { createProject, getProjectDetail } from "@/server/services/project-service";
import type { ClipCategory, Transcript } from "@/types";

export const videoUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

export async function until<T>(
  read: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs = 45_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Analyze a video through the real service and wait for the outcome. */
export async function analyze(id: string, category: ClipCategory = "talking") {
  const { projectId } = await createProject(videoUrl(id), category);
  return until(
    () => getProjectDetail(projectId),
    (p) => ["completed", "failed"].includes(p.status),
  );
}

export async function storedTranscript(projectId: string): Promise<Transcript | null> {
  const row = await prisma.transcript.findUnique({ where: { projectId } });
  return row ? (JSON.parse(row.data) as Transcript) : null;
}

/** What the app asked yt-dlp for, in order: "captions" / "video". */
export function ytdlpCalls(id: string): string[] {
  return readFileSync(process.env.FAKE_YTDLP_LOG!, "utf8")
    .split("\n")
    .filter((l) => l.endsWith(` ${id}`))
    .map((l) => l.split(" ")[0]!);
}

/** Clip helpers bound to one analyzed project. */
export function clipsOf(projectId: string) {
  const fileOf = (clipId: string) =>
    path.join(process.env.STORAGE_PATH!, "projects", projectId, "clips", `${clipId}.mp4`);
  return {
    fileOf,
    /** Wait until a clip is finished, either way. */
    settled: (id: string) =>
      until(() => getClip(id), (c) => c.status === "completed" || c.status === "failed"),
    /** Actual length of the rendered file. */
    seconds: async (id: string) => (await probeVideo(fileOf(id))).durationSec,
    /** A new clip row, not yet rendering. */
    create: (data: object = {}) =>
      prisma.generatedClip.create({
        data: { projectId, title: "T", startSec: 2, endSec: 14, ...data },
      }),
  };
}
