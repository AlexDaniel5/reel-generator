import { existsSync } from "node:fs";
import { beforeAll, describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import { recoverInterruptedJobs } from "@/lib/jobs/manager";
import { createProject, getProjectDetail } from "@/server/services/project-service";
import { analyze, clipsOf, until, videoUrl } from "./support/app";

type Project = Awaited<ReturnType<typeof analyze>>;
let project: Project;
let clips: ReturnType<typeof clipsOf>;
beforeAll(async () => {
  project = await analyze("goodcaptns1");
  clips = clipsOf(project.id);
});

describe("after the server was killed mid-work", () => {
  it("fails the stuck analysis with an explanation and resumes the renders", async () => {
    // What a killed process leaves behind: rows that claim to be in progress.
    const stuck = await prisma.project.create({ data: { url: videoUrl("goodcaptns1"), status: "downloading" } });
    await prisma.job.create({ data: { projectId: stuck.id, type: "analyze", status: "downloading", progress: 10 } });
    const rendering = await clips.create({ status: "rendering", endSec: 5 });
    const queued = await clips.create({ status: "queued", endSec: 6 });

    expect(await recoverInterruptedJobs()).toEqual({ analyses: 1, renders: 2 });

    const p = await getProjectDetail(stuck.id);
    expect(p).toMatchObject({ status: "failed", error: expect.stringMatching(/server restarted/) });
    expect(p.job).toMatchObject({ status: "failed" });
    for (const { id } of [rendering, queued]) {
      expect((await clips.settled(id)).status).toBe("completed");
      expect(existsSync(clips.fileOf(id))).toBe(true);
    }
    expect((await getProjectDetail(project.id)).status).toBe("completed"); // untouched
  });

  it("leaves work that is running in this process alone", async () => {
    const { projectId } = await createProject(videoUrl("goodcaptns2"), "talking");
    await recoverInterruptedJobs();
    const p = await until(() => getProjectDetail(projectId), (x) => ["completed", "failed"].includes(x.status));
    expect(p.status).toBe("completed");
  });
});
