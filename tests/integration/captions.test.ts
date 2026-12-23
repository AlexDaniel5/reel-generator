import { describe, it, expect } from "vitest";
import { MockTranscriptionProvider } from "@/lib/transcription/mock-provider";
import { analyze, storedTranscript, ytdlpCalls } from "./support/app";

/** A sentence only the mock transcriber could have produced. */
const PLACEHOLDER = "biggest mistake most beginners make";

describe("a real video without a transcription service", () => {
  it("uses the video's own captions, each line once", async () => {
    const p = await analyze("goodcaptns1");
    expect(p.status).toBe("completed");
    expect(p.suggestions.length).toBeGreaterThan(0);

    const t = (await storedTranscript(p.id))!;
    expect(t.text).toMatch(/^the biggest mistake I made was building for a whole year alone nobody/);
    expect(t.text.match(/one single button/g)).toHaveLength(1);
    expect(t.text).not.toContain(PLACEHOLDER);
  });

  it.each([
    ["has no captions", "nocaptions1", /no English captions.*TRANSCRIPTION_PROVIDER/],
    ["is refused captions by YouTube", "ratelimit01", /limiting caption downloads.*try again/],
  ])("fails, before downloading, when it %s", async (_n, id, message) => {
    const p = await analyze(id);
    expect(p.status).toBe("failed");
    expect(p.error).toMatch(message);
    expect(p.job).toMatchObject({ status: "failed", error: p.error, stage: p.error });
    expect(p.suggestions).toEqual([]);
    expect(await storedTranscript(p.id)).toBeNull();
    expect(ytdlpCalls(id)).toEqual(["captions"]);
  });

  it("fails when the captions hold only music tags", async () => {
    const p = await analyze("musonly0001");
    expect(p.status).toBe("failed");
    expect(p.error).toMatch(/no English captions/);
    expect(await storedTranscript(p.id)).toBeNull();
  });

  it("keeps a caption track that arrived even if a second one was refused", async () => {
    const p = await analyze("partial0001");
    expect(p.status).toBe("completed");
    expect((await storedTranscript(p.id))!.text).toContain("ten customers");
  });

  it("reports a private video as private, not as a caption problem", async () => {
    const p = await analyze("private0001");
    expect(p.error).toBe("This video is private and can't be processed.");
  });

  it("does not ask for captions for gameplay, which never uses them", async () => {
    const p = await analyze("nocaptions2", "smash_ultimate");
    expect(p.status).toBe("completed");
    expect(ytdlpCalls("nocaptions2")).toEqual(["video"]);
  });
});

describe("the offline demo", () => {
  it("still gets placeholder text, because its video is synthetic too", async () => {
    const { resolveTranscript } = await import("@/lib/transcription/resolve");
    const mock = new MockTranscriptionProvider();
    const localPath = process.env.FAKE_YTDLP_VIDEO!;
    const t = await resolveTranscript({ localPath, synthetic: true }, 60, mock);
    expect(t.text).toContain(PLACEHOLDER);
    await expect(resolveTranscript({ localPath }, 60, mock)).rejects.toMatchObject({
      code: "NO_CAPTIONS",
    });
  });
});
