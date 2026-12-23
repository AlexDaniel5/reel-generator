import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, it, expect } from "vitest";
import type { Transcript } from "@/types";
import { AnthropicClipSelectionProvider } from "./anthropic-provider";

/** The real SDK talking to a local stand-in for the API. */
let server: Server;
let requests: { model: string; max_tokens: number; messages: { content: string }[] }[] = [];
let reply: { status: number; body: unknown };

const message = (text: string, stop_reason = "end_turn") => ({
  status: 200,
  body: {
    id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason, stop_sequence: null,
    content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 },
  },
});
const moments = (...list: object[]) => message(JSON.stringify({ moments: list }));

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(reply.status, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  delete process.env.ANTHROPIC_BASE_URL;
  server.close();
});
beforeEach(() => (requests = []));

/** `minutes` of speech: a numbered sentence every 4 seconds. */
function talk(minutes: number): Transcript {
  const segments = Array.from({ length: minutes * 15 }, (_, i) => {
    const text = `Point ${i} is that the plan needs one more careful look.`;
    const tokens = text.split(" ");
    return {
      text, start: i * 4, end: i * 4 + 3.5,
      words: tokens.map((t, k) => ({ text: t, start: i * 4 + k * 0.3, end: i * 4 + k * 0.3 + 0.28 })),
    };
  });
  return { text: "", durationSec: minutes * 60, segments };
}

const opts = { minSeconds: 10, maxSeconds: 30, maxSuggestions: 8 };
const find = (t = talk(10)) =>
  new AnthropicClipSelectionProvider("test-key", "test-model").findClips(t, t.durationSec, opts);
const moment = (o: object) => ({
  title: "T", hook: "H", peakScore: 80, hookScore: 80, contentScore: 80, standalone: 80,
  viralPotential: 80, ideaStart: 100, peakStart: 108, peakEnd: 111, resolutionEnd: 120, ...o,
});

describe("AnthropicClipSelectionProvider", () => {
  it("ends the clip where Claude says the idea resolves", async () => {
    reply = moments(moment({ resolutionEnd: 119 }));
    const early = (await find())[0]!;
    reply = moments(moment({ resolutionEnd: 128 }));
    const late = (await find())[0]!;
    expect(Math.abs(early.end - 119)).toBeLessThan(3);
    expect(Math.abs(late.end - 128)).toBeLessThan(3);
  });

  it.each([
    ["a 5 minute span", { ideaStart: 60, peakStart: 100, peakEnd: 350, resolutionEnd: 360 }],
    ["a 1 second span", { ideaStart: 100, peakStart: 100, peakEnd: 101, resolutionEnd: 101 }],
    ["times in the wrong order", { ideaStart: 300, peakStart: 120, peakEnd: 90, resolutionEnd: 10 }],
    ["missing times", { ideaStart: undefined, peakEnd: undefined, resolutionEnd: null }],
    ["the last second", { ideaStart: 599, peakStart: 599, peakEnd: 600, resolutionEnd: 600 }],
  ])("keeps the clip within limits for %s", async (_name, o) => {
    reply = moments(moment(o));
    const [clip] = await find();
    expect(clip!.end - clip!.start).toBeGreaterThanOrEqual(10 - 0.011);
    expect(clip!.end - clip!.start).toBeLessThanOrEqual(30.001);
  });

  it("ignores a moment that isn't in the video", async () => {
    reply = moments(moment({ ideaStart: 5000, peakStart: 5005 }), moment({ title: "Real" }));
    expect((await find()).map((c) => c.title)).toEqual(["Real"]);
  });

  it("skips moments Claude itself says don't stand alone, however exciting", async () => {
    reply = moments(moment({ title: "Needs context", standalone: 15, peakScore: 100, hookScore: 100 }));
    expect(await find()).toEqual([]);
  });

  it("sends the whole transcript of a two hour video", async () => {
    reply = moments();
    await find(talk(120));
    expect(requests[0]!.messages[0]!.content).toContain("Point 1799 is");
  });

  it("doesn't pay for a request when nobody speaks", async () => {
    expect(await find({ text: "", durationSec: 60, segments: [] })).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it.each([
    ["a cut-off answer", () => message('{"moments":[{"ti', "max_tokens"), /cut off/],
    ["a refusal", () => message("", "refusal"), /declined/],
    ["prose instead of JSON", () => message("Sorry, no."), /unreadable/],
    ["a bad key", () => ({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "x" } } }), /AI_API_KEY/],
    ["an unknown model", () => ({ status: 404, body: { type: "error", error: { type: "not_found_error", message: "x" } } }), /AI_MODEL/],
  ])("explains %s", async (_name, make, expected) => {
    reply = make();
    await expect(find()).rejects.toThrow(expected);
  });
});
