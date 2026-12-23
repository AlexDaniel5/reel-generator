import { beforeAll, describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import { startRender } from "@/lib/jobs/manager";
import {
  editAndRerenderClip, generateClipsFromSuggestions, getClip, requeueClip,
} from "@/server/services/clip-service";
import { analyze, clipsOf, until } from "./support/app";

type Project = Awaited<ReturnType<typeof analyze>>;
let project: Project;
let clips: ReturnType<typeof clipsOf>;
beforeAll(async () => {
  project = await analyze("goodcaptns1");
  clips = clipsOf(project.id);
});

describe("suggestions", () => {
  it("respect the configured limits, and so do the files rendered from them", async () => {
    expect(project.suggestions.length).toBeGreaterThan(0);
    const made = await generateClipsFromSuggestions(
      project.id, project.suggestions.map((s) => s.id), "classic",
    );
    for (const { id } of made) {
      const clip = await clips.settled(id);
      expect(clip.status).toBe("completed");
      const length = await clips.seconds(id);
      expect(length).toBeGreaterThanOrEqual(9.9);
      expect(length).toBeLessThanOrEqual(30.1);
      expect(Math.abs(length - (clip.end - clip.start))).toBeLessThan(0.1);
    }
  });
});

describe("asking for the same clip twice", () => {
  it("returns the existing clip, even for simultaneous requests", async () => {
    const ask = () => generateClipsFromSuggestions(project.id, [project.suggestions[0]!.id], "bold");
    const answers = await Promise.all([ask(), ask(), ask(), ask()]);
    expect(new Set(answers.map((a) => a[0]!.id)).size).toBe(1);
    const again = await ask();
    expect(again[0]!.id).toBe(answers[0]![0]!.id);
    await clips.settled(again[0]!.id);
  });

  it("makes a separate clip for a different caption style, or after an edit", async () => {
    const sid = project.suggestions[0]!.id;
    const [a] = await generateClipsFromSuggestions(project.id, [sid], "minimal");
    const [b] = await generateClipsFromSuggestions(project.id, [sid], "highlight");
    expect(b!.id).not.toBe(a!.id);
    await editAndRerenderClip(a!.id, { title: "Mine now" });
    const [c] = await generateClipsFromSuggestions(project.id, [sid], "minimal");
    expect(c!.id).not.toBe(a!.id);
    await Promise.all([a, b, c].map((x) => clips.settled(x!.id)));
    expect((await getClip(a!.id)).title).toBe("Mine now");
  });
});

describe("many renders at once", () => {
  it("never runs more than the limit, and finishes them all", async () => {
    const made = await Promise.all(Array.from({ length: 7 }, (_, i) => clips.create({ startSec: i, endSec: i + 4 })));
    made.forEach((c) => startRender(c.id));
    let most = 0;
    await until(
      async () => {
        const rows = await prisma.generatedClip.findMany({ where: { id: { in: made.map((c) => c.id) } } });
        most = Math.max(most, rows.filter((r) => r.status === "rendering").length);
        return rows;
      },
      (rows) => rows.every((r) => r.status === "completed"),
    );
    expect(most).toBe(2);
  });
});

describe("a failed render", () => {
  it("says why, and can be retried", async () => {
    const { id } = await clips.create({ startSec: 500, endSec: 510 }); // past the end of the video
    startRender(id);
    expect(await clips.settled(id)).toMatchObject({ status: "failed", error: expect.stringMatching(/beyond the end/) });
    await prisma.generatedClip.update({ where: { id }, data: { startSec: 3, endSec: 6 } });
    await requeueClip(id);
    expect(await clips.settled(id)).toMatchObject({ status: "completed", error: null });
  });
});
