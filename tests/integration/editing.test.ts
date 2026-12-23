import { beforeAll, describe, it, expect } from "vitest";
import { startRender } from "@/lib/jobs/manager";
import { editAndRerenderClip, getClip } from "@/server/services/clip-service";
import { analyze, clipsOf } from "./support/app";

type Project = Awaited<ReturnType<typeof analyze>>;
let project: Project;
let clips: ReturnType<typeof clipsOf>;
beforeAll(async () => {
  project = await analyze("goodcaptns1");
  clips = clipsOf(project.id);
});

describe("editing while a clip renders", () => {
  it.each([0, 5, 40, 150, 400])("ends with a file matching the edit (edit after %ims)", async (delay) => {
    const { id } = await clips.create({ startSec: 1, endSec: 25 });
    startRender(id);
    await new Promise((r) => setTimeout(r, delay));
    await editAndRerenderClip(id, { start: 30, end: 33 });
    const clip = await clips.settled(id);
    expect(clip).toMatchObject({ status: "completed", start: 30, end: 33 });
    expect(await clips.seconds(id)).toBeCloseTo(3, 0);
  });

  it("uses the last of several quick edits, and never reports an outdated file as ready", async () => {
    const { id } = await clips.create({ startSec: 1, endSec: 20 });
    startRender(id);
    for (const end of [30, 28, 26, 14]) {
      await editAndRerenderClip(id, { start: 10, end });
      const now = await getClip(id);
      if (now.status === "completed") expect(await clips.seconds(id)).toBeCloseTo(end - 10, 0);
      await new Promise((r) => setTimeout(r, 60));
    }
    expect((await clips.settled(id)).end).toBe(14);
    expect(await clips.seconds(id)).toBeCloseTo(4, 0);
  });
});
