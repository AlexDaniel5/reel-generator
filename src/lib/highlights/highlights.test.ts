import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import type { Sentence } from "@/lib/ai/narrative";
import { cleanCut } from "./boundaries";
import { settle } from "./index";
import { judgeCandidate, judgeWindow } from "./judge";
import { GTA6 } from "./profiles/gta6";
import { overallScore, rejection } from "./score";
import { unexplainedSpikes } from "./signals";
import { pickCandidates, surveyVideo } from "./survey";
import { parseStamp, stamp } from "./time";
import type { Candidate, Highlight, Scores, Verdict } from "./types";
import { applyCheck, verifyVerdict, verifyWindow, type Check } from "./verify";
import { UnusableAnswer, type VisionModel, type VisionRequest } from "@/lib/vision";

const scores = (all: number, o: Partial<Scores> = {}): Scores => ({
  entertainment: all, unexpectedness: all, visualInterest: all, context: all,
  payoff: all, hook: all, replay: all, shareability: all, ...o,
});
const verdict = (o: Partial<Verdict> = {}): Verdict => ({
  whatHappens: "A deer runs out and throws the rider off.", evidence: [110], category: "fail",
  whyEntertaining: "It happens right after he asks for luck.", concerns: "Short.", scores: scores(8),
  worthPosting: true, start: 100, moment: 110, end: 120, title: "T", hook: "H", ...o,
});
const reject = (o: Partial<Verdict>) => {
  const v = verdict(o);
  return rejection(v, overallScore(v, GTA6), 65);
};

describe("what may be recommended", () => {
  it("a clear, entertaining event", () => expect(reject({})).toBeNull());

  it.each([
    ["an event no frame shows", { evidence: [] }],
    ["something the model itself wouldn't post", { worthPosting: false }],
    ["a dull event with a good average", { scores: scores(9, { entertainment: 4 }) }],
    ["a build-up to nothing", { scores: scores(9, { payoff: 3 }) }],
    ["an in-joke nobody else follows", { scores: scores(9, { context: 3 }) }],
    ["funny talk over footage with nothing to see", { scores: scores(9, { visualInterest: 2 }) }],
    ["something merely okay throughout", { scores: scores(6) }],
  ] satisfies [string, Partial<Verdict>][])("never %s", (_name, o) => {
    expect(reject(o)).toEqual(expect.any(String));
  });

  it("scores the full range, so good and dull moments don't look alike", () => {
    const of = (n: number) => overallScore(verdict({ scores: scores(n) }), GTA6);
    expect([of(0), of(5), of(10)]).toEqual([0, 50, 100]);
  });
});

describe("loud moments", () => {
  const quiet = Array.from({ length: 300 }, () => -30);
  const signals = { audio: [], motion: [], loudness: quiet.map((v, t) => (t === 150 ? 0 : v)) };

  it("earn a closer look with no promise attached, and nothing more", () => {
    const [spike] = unexplainedSpikes(signals, [], 1);
    expect(spike).toMatchObject({ start: 144, end: 156, promise: 0, source: "signal" });
  });
  it("aren't looked at twice when the survey already noted them", () => {
    const known: Candidate = { start: 140, end: 160, lead: "", promise: 7, source: "survey" };
    expect(unexplainedSpikes(signals, [known], 1).every((c) => c.start > 160 || c.end < 140)).toBe(true);
  });
});

describe("candidates", () => {
  const note = (start: number, end: number, promise: number): Candidate => ({
    start, end, promise, lead: `at ${start}`, source: "survey",
  });
  it("joins notes about one event that a window edge split in two", () => {
    expect(pickCandidates([note(50, 60, 4), note(58, 70, 7)], 9)).toMatchObject([{ start: 50, end: 70, promise: 7 }]);
  });
  it("drops the least promising when there are too many, and stays in time order", () => {
    expect(pickCandidates([note(10, 20, 9), note(100, 110, 2), note(200, 210, 5)], 2).map((c) => c.start)).toEqual([10, 200]);
  });
  it("are shown with what led up to them and what followed", () => {
    expect(judgeWindow(note(100, 110, 5), 1000)).toEqual({ start: 88, end: 118, step: 1 });
    expect(judgeWindow(note(990, 998, 5), 1000).end).toBe(1000);
  });
});

describe("the second look", () => {
  const found = { ...verdict(), rejected: null };
  const check = (o: Partial<Check> = {}): Check => ({
    seen: "", cause: "", wrongClaims: [], mainEventHappens: true, corrected: "A car hits the rider.",
    appeal: "The timing.", stillWorthPosting: true, title: "Car hits rider", hook: "So calm", ...o,
  });
  it("leaves an accurate description alone", () => expect(applyCheck(found, check())).toEqual(found));
  it("corrects what was wrong everywhere a viewer would read it", () => {
    expect(applyCheck(found, check({ wrongClaims: ["jumped on purpose"] }))).toMatchObject({
      whatHappens: "A car hits the rider.", whyEntertaining: "The timing.", title: "Car hits rider", hook: "So calm", rejected: null,
    });
  });
  it("rejects a moment that didn't happen, or whose appeal was the mistake", () => {
    expect(applyCheck(found, check({ mainEventHappens: false })).rejected).toBeTruthy();
    expect(applyCheck(found, check({ wrongClaims: ["x"], stillWorthPosting: false })).rejected).toBeTruthy();
  });
  it("covers the instant itself, before and after, inside the video", () => {
    expect(verifyWindow(verdict({ moment: 110 }), 1000)).toEqual({ start: 105, end: 117, step: 0.5 });
    expect(verifyWindow(verdict({ moment: 998 }), 1000).end).toBe(1000);
  });
});

describe("overlapping clips", () => {
  const h = (start: number, end: number, score: number): Highlight => ({
    ...verdict({ start, end, title: `${score}` }), score, rejected: null,
  });
  it("keeps the stronger one and says why the other went", () => {
    const { recommended, rejected } = settle([h(100, 120, 70), h(110, 130, 85), h(300, 320, 75)]);
    expect(recommended.map((x) => x.score)).toEqual([85, 75]);
    expect(rejected[0]!.rejected).toContain("85");
  });
  it("recommends nothing when nothing is good enough", () => {
    expect(settle([{ ...h(1, 9, 30), rejected: "dull" }]).recommended).toEqual([]);
  });
});

describe("cuts", () => {
  const limits = { minSeconds: 8, maxSeconds: 45 };
  const say = (start: number, end: number): Sentence => ({ start, end, text: "words" }) as Sentence;
  const cut = (start: number, moment: number, end: number, s: Sentence[] = [], duration = 1000) =>
    cleanCut({ start, moment, end }, s, [], duration, limits);

  it("lets the content decide the length", () => {
    expect(cut(100, 110, 114)).toEqual({ start: 100, end: 114 });
    expect(cut(100, 125, 138)).toEqual({ start: 100, end: 138 });
  });
  it("gives up setup, never the payoff, when the setup is long", () => {
    const c = cut(100, 190, 200);
    expect(c).toEqual({ start: 155, end: 200 });
  });
  it("keeps a payoff in the last seconds of the video", () => {
    expect(cut(985, 997, 1003)).toEqual({ start: 985, end: 1000 });
    expect(cut(997, 999, 1000)).toEqual({ start: 992, end: 1000 });
  });
  it("doesn't cut a sentence in half at either end", () => {
    const c = cut(100, 110, 120, [say(98.5, 101), say(119, 121.5)]);
    expect(c.start).toBeLessThan(98.5);
    expect(c.end).toBeGreaterThan(121.5);
  });
});

describe("time stamps", () => {
  it("read back what is drawn on the frames", () => {
    for (const t of [0, 59, 60, 798, 3725]) expect(parseStamp(stamp(t))).toBe(t);
    expect(parseStamp("1:02:05")).toBe(3725);
    expect(parseStamp("soon")).toBeNull();
  });
});

describe("what the model is asked for", () => {
  it("is a shape Claude's API accepts: no ranges or list lengths, every field required", async () => {
    const schemas: object[] = [];
    const model: VisionModel = {
      name: "recorder",
      ready: async () => {},
      ask: async <T>(r: VisionRequest<T>): Promise<T> => {
        schemas.push(z.toJSONSchema(r.schema));
        throw new UnusableAnswer("only recording");
      },
    };
    const sheet = { file: "x.jpg", times: [0, 2] };
    const note: Candidate = { start: 0, end: 5, lead: "", promise: 5, source: "survey" };
    await surveyVideo(model, GTA6, [sheet], [], { title: "", durationSec: 60 }, () => {});
    await judgeCandidate(model, GTA6, note, { start: 0, end: 5, step: 1 }, [sheet], [], "").catch(() => {});
    await verifyVerdict(model, GTA6, verdict(), { start: 0, end: 5 }, [sheet], []).catch(() => {});
    expect(schemas).toHaveLength(3);
    expect(JSON.stringify(schemas)).not.toMatch(/"(minimum|maximum|minItems|maxItems|multipleOf|oneOf)"/);
    expect(JSON.stringify(schemas)).not.toMatch(/"additionalProperties":(?!false)/);
  });
});
