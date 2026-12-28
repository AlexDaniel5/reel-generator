import { execFileSync } from "node:child_process";
import path from "node:path";
import ffmpeg from "ffmpeg-static";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The real job pipeline, ffmpeg and database, with a scripted stand-in for the
 * vision model. These prove what the app does with an answer. Whether a real
 * model's answers are any good is measured by scripts/eval-highlights.ts.
 */
type Kind = "survey" | "judge" | "review";
interface Ask { kind: Kind; prompt: string; images: number }
const fake = await vi.hoisted(async () => {
  const { createServer } = await import("node:http");
  const state = {
    up: true,
    asks: [] as { kind: string; prompt: string; images: number }[],
    survey: (_prompt: string): object[] => [],
    judge: (_prompt: string): object => ({}),
    review: (_prompt: string): object => ({}),
  };
  const server = createServer((req, res) => {
    if (!state.up) return void req.socket.destroy();
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: [{ name: "stand-in:1" }] }));
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const { content: prompt, images } = body.messages[1];
      const fields = body.format.properties;
      const kind = fields.observations ? "judge" : fields.complete ? "review" : "survey";
      state.asks.push({ kind, prompt, images: images.length });
      const answer =
        kind === "survey" ? { summary: "Riding.", moments: state.survey(prompt) } : state[kind](prompt);
      res.end(JSON.stringify({ message: { content: JSON.stringify(answer) } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.VISION_PROVIDER = "ollama";
  process.env.VISION_MODEL = "stand-in:1";
  process.env.VISION_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return Object.assign(state, { close: () => server.close() });
});

import { analyze, storedTranscript, ytdlpCalls } from "./support/app";

const all = (n: number) => ({
  entertainment: n, unexpectedness: n, visualInterest: n, context: n, payoff: n, hook: n, replay: n, shareability: n,
});
const great = {
  observations: "0:24 the rider is in the air.", whatHappens: "A deer throws the rider off the bike.",
  evidence: ["0:24"], category: "fail", concerns: "Short.", whyEntertaining: "Nobody expects the deer.",
  scores: all(8), worthPosting: true, clipStart: "0:15", keyInstant: "0:24", clipEnd: "0:30",
};
const nothing = {
  ...great, observations: "The road goes by.", whatHappens: "The player rides along a road.", evidence: [],
  concerns: "Nothing happens.", whyEntertaining: "Nothing in particular", scores: all(1), worthPosting: false,
};

/** The second look, by someone who only gets the finished cut. */
const agrees = {
  seen: "0:24 a deer runs out; the rider goes over the bars.", whatHappens: "A deer throws the rider off the bike.",
  complete: true, category: "fail", whyEntertaining: "Nobody expects the deer.", concerns: "Short.",
  scores: all(8), worthPosting: true, title: "Deer ends the run", hook: "Watch the treeline",
};

beforeEach(() => {
  Object.assign(fake, { up: true, survey: () => [], judge: () => nothing, review: () => agrees });
  fake.asks.length = 0;
});
afterAll(() => fake.close());

describe("GTA 6 highlights", () => {
  it("finds a good moment in a video where nobody speaks", async () => {
    fake.survey = () => [{ start: "0:20", end: "0:28", whatHappens: "Rider thrown", promise: "great" }];
    fake.judge = (prompt) => (prompt.includes("Rider thrown") ? great : nothing);
    const p = await analyze("nocaptions4", "gta6");

    expect(p.status).toBe("completed");
    expect(ytdlpCalls("nocaptions4")).toEqual(["captions", "video"]);
    expect(await storedTranscript(p.id)).toBeNull();
    const [clip, ...others] = p.suggestions.filter((s) => !s.rejected);
    expect(others).toEqual([]);
    expect(clip).toMatchObject({ title: "Deer ends the run", category: "fail", score: 80 });
    expect(clip!.reason).toContain("A deer throws the rider off");
    expect(clip!.start).toBeLessThanOrEqual(16);
    expect(clip!.end).toBeGreaterThanOrEqual(29);
    // It was judged on a sequence of frames, not a single picture.
    expect((fake.asks as Ask[]).every((a) => a.images >= 2)).toBe(true);
  });

  it("doesn't publish a claim the second look contradicts", async () => {
    fake.survey = () => [{ start: "0:20", end: "0:28", whatHappens: "Rider thrown", promise: "great" }];
    fake.judge = (prompt) => (prompt.includes("Rider thrown") ? great : nothing);
    fake.review = () => ({ ...agrees, whatHappens: "A car throws the rider off.", title: "Car ends the run" });
    const p = await analyze("nocaptions7", "gta6");
    const [clip] = p.suggestions.filter((s) => !s.rejected);
    expect(clip).toMatchObject({ title: "Car ends the run" });
    expect(clip!.reason).toContain("A car throws the rider off");
    expect(clip!.reason).not.toContain("deer throws");
  });

  it.each([
    ["ends before the outcome", { complete: false }, /ends before the outcome/],
    ["is dull once cut", { scores: all(3) }, /Not entertaining enough/],
    ["wouldn't be posted by the second viewer", { worthPosting: false, concerns: "Seen it before." }, /Seen it before/],
  ])("turns down a clip that %s", async (name, opinion, reason) => {
    fake.survey = () => [{ start: "0:20", end: "0:28", whatHappens: "Rider thrown", promise: "great" }];
    fake.judge = (prompt) => (prompt.includes("Rider thrown") ? great : nothing);
    fake.review = () => ({ ...agrees, ...opinion });
    const p = await analyze(`nocap${name.length}`.padEnd(11, "x"), "gta6");
    expect(p.suggestions.filter((s) => !s.rejected)).toEqual([]);
    expect(p.suggestions.map((s) => s.rejected).join(" ")).toMatch(reason);
  });

  it("doesn't recommend a loud noise during ordinary play", async () => {
    const video = process.env.FAKE_YTDLP_VIDEO!;
    const loud = path.join(process.env.STORAGE_PATH!, "..", "loud.mp4");
    // Silence, then a burst at full volume at 0:40.
    execFileSync(ffmpeg as unknown as string, [
      "-v", "error", "-y", "-i", video, "-af", "volume='if(between(t,40,42),8,0.01)':eval=frame", "-c:v", "copy", loud,
    ]);
    process.env.FAKE_YTDLP_VIDEO = loud;
    try {
      const p = await analyze("nocaptions5", "gta6");
      expect(p.status).toBe("completed");
      expect(p.suggestions.filter((s) => !s.rejected)).toEqual([]);
      const looked = p.suggestions.filter((s) => s.start < 41 && s.end > 41);
      expect(looked).toHaveLength(1); // the burst was checked, and turned down
      expect(looked[0]!.score).toBeLessThan(20);
      expect(looked[0]!.rejected).toMatch(/don't show/);
    } finally {
      process.env.FAKE_YTDLP_VIDEO = video;
    }
  });

  it("uses what was said, and keeps it for the reel's captions", async () => {
    fake.survey = () => [{ start: "0:20", end: "0:28", whatHappens: "Rider thrown", promise: "great" }];
    const p = await analyze("gtaspeech01", "gta6");
    expect(p.status).toBe("completed");
    expect(await storedTranscript(p.id)).not.toBeNull();
    expect((fake.asks as Ask[]).some((a) => /\[0:\d\d\] \w+/.test(a.prompt))).toBe(true);
  });

  it("says what to do when the vision model isn't running, before downloading anything", async () => {
    fake.up = false;
    const p = await analyze("novision001", "gta6");
    expect(p.status).toBe("failed");
    expect(p.error).toContain("npm run vision");
    expect(p.suggestions).toEqual([]);
    expect(ytdlpCalls("novision001")).toEqual([]);
  });

  it("carries on when the model garbles one answer", async () => {
    fake.survey = () => [{ start: "nonsense", end: "0:28", whatHappens: "?", promise: "great" }];
    fake.judge = () => ({ wrong: "shape" });
    const p = await analyze("nocaptions6", "gta6");
    expect(p.status).toBe("completed");
    expect(p.suggestions).toEqual([]);
  });
});
