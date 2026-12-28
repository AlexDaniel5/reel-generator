import { describe, it, expect } from "vitest";
import {
  clipSummary, latestOnly, needsPolling, phaseOf, receive, type OpenProject,
} from "./project-state";
import type { ProjectDetailDto } from "./types";

function project(id: string, jobStatus: string, clips: string[] = []): ProjectDetailDto {
  return {
    id, url: "", title: null, category: "talking", status: jobStatus, error: null,
    hasTranscript: false, sourceVideo: null, suggestions: [],
    job: { id: `job-${id}`, status: jobStatus, stage: null, progress: 0, error: null },
    clips: clips.map((status, i) => ({
      id: `${i}`, suggestionId: null, title: "", start: 0, end: 1, captionStyle: "classic", captionLook: {}, wordFixes: [],
      status, error: null, note: null, hasVideo: false, updatedAt: "",
    })),
  };
}
const opened = (id: string, status: string, clips?: string[]): OpenProject => ({
  id, data: project(id, status, clips),
});

describe("opening a second video", () => {
  it("forgets the first one's result, so its 'completed' can't end the new analysis", () => {
    const second: OpenProject = { id: "b", data: null };
    expect(phaseOf(second)).toBe("loading");
    const afterLateReply = receive(second, project("a", "completed"));
    expect(afterLateReply).toEqual(second);
    expect(needsPolling(afterLateReply)).toBe(true);
    expect(phaseOf(receive(second, project("b", "analyzing")))).toBe("analyzing");
  });

  it("ignores replies after the project was closed", () => {
    expect(receive(null, project("a", "completed"))).toBeNull();
  });
});

describe("phaseOf / needsPolling", () => {
  it.each([
    ["queued", "analyzing", true],
    ["downloading", "analyzing", true],
    ["analyzing", "analyzing", true],
    ["completed", "ready", false],
    ["failed", "failed", false],
  ])("job %s → %s", (status, phase, polls) => {
    expect(phaseOf(opened("a", status))).toBe(phase);
    expect(needsPolling(opened("a", status))).toBe(polls);
  });

  it("isn't finished until the project row says so, even if the job row is ahead", () => {
    const torn = opened("a", "downloading");
    torn.data!.job!.status = "failed";
    expect(phaseOf(torn)).toBe("analyzing");
    expect(needsPolling(torn)).toBe(true);
  });

  it("keeps polling while any clip is queued or rendering", () => {
    expect(needsPolling(opened("a", "completed", ["completed", "queued"]))).toBe(true);
    expect(needsPolling(opened("a", "completed", ["completed", "rendering"]))).toBe(true);
    expect(needsPolling(opened("a", "completed", ["completed", "failed"]))).toBe(false);
  });

  it("does nothing when no project is open", () => {
    expect(phaseOf(null)).toBe("idle");
    expect(needsPolling(null)).toBe(false);
  });
});

describe("latestOnly", () => {
  it("drops a reply that was requested before one already applied", () => {
    const order = latestOnly();
    const poll = order.begin();
    const afterSave = order.begin();
    expect(order.accept(afterSave)).toBe(true);
    expect(order.accept(poll)).toBe(false);
    expect(order.accept(order.begin())).toBe(true);
  });
});

describe("clipSummary", () => {
  it("counts only finished clips", () => {
    expect(clipSummary([{ status: "completed" }, { status: "completed" }])).toBe("2 ready");
    expect(clipSummary([{ status: "completed" }, { status: "rendering" }])).toBe("1 of 2 ready");
  });
});
