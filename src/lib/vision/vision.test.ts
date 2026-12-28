import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { AnthropicVisionModel } from "./anthropic";
import { OllamaVisionModel } from "./ollama";
import { UnusableAnswer } from "./types";

/** Both adapters talking to a local stand-in for their API. */
let server: Server;
let base: string;
let dir: string;
/** Whatever was sent: the two APIs take differently shaped requests. */
let requests: { url: string; body: ReturnType<typeof JSON.parse> }[] = [];
let replies: { status?: number; body: unknown }[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "vision-test-"));
  writeFileSync(path.join(dir, "a.jpg"), "AAA");
  writeFileSync(path.join(dir, "b.jpg"), "BBB");
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push({ url: req.url!, body: raw ? JSON.parse(raw) : null });
      const { status = 200, body } = replies.shift() ?? { status: 500, body: {} };
      res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_BASE_URL = base;
});
afterAll(() => {
  delete process.env.ANTHROPIC_BASE_URL;
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  requests = [];
  replies = [];
});

const ask = () => ({
  system: "S", prompt: "P", images: ["a.jpg", "b.jpg"].map((f) => path.join(dir, f)),
  schema: z.object({ n: z.number().max(10) }),
});
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("Ollama", () => {
  const model = () => new OllamaVisionModel(base, "m:1");
  const says = (content: string) => ({ body: { message: { content } } });

  it("sends the images in order and asks for the schema", async () => {
    replies = [says('{"n":3}')];
    expect(await model().ask(ask())).toEqual({ n: 3 });
    const { url, body } = requests[0]!;
    expect(url).toBe("/api/chat");
    expect(body.messages[1].images).toEqual([b64("AAA"), b64("BBB")]);
    expect(body.format.required).toEqual(["n"]);
  });
  it("asks once more after an unusable answer, then gives up", async () => {
    replies = [says('{"n":'), says('{"n":4}')];
    expect(await model().ask(ask())).toEqual({ n: 4 });
    replies = [says('{"n":99}'), says("sorry")];
    await expect(model().ask(ask())).rejects.toBeInstanceOf(UnusableAnswer);
  });
  it("reports a server that breaks or goes away mid-request", async () => {
    replies = [{ status: 500, body: { error: "out of memory" } }];
    await expect(model().ask(ask())).rejects.toThrow("vision model failed");
    await expect(new OllamaVisionModel("http://127.0.0.1:1", "m:1").ask(ask())).rejects.toThrow("stopped responding");
  });
  it("says how to start or install what is missing", async () => {
    await expect(new OllamaVisionModel("http://127.0.0.1:1", "m:1").ready()).rejects.toThrow("npm run vision");
    replies = [{ body: { models: [{ name: "other:1" }] } }];
    await expect(model().ready()).rejects.toThrow("setup:vision");
    replies = [{ body: { models: [{ name: "m:1" }] } }];
    await expect(model().ready()).resolves.toBeUndefined();
  });
});

describe("Claude", () => {
  const model = (key = "k") => new AnthropicVisionModel(key, "claude-test");
  const says = (text: string, stop_reason = "end_turn") => ({
    body: {
      id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason, stop_sequence: null,
      content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

  it("sends the images before the question and asks for the schema", async () => {
    replies = [says('{"n":3}')];
    expect(await model().ask(ask())).toEqual({ n: 3 });
    const { body } = requests[0]!;
    expect(body.messages[0].content.map((c: { type: string }) => c.type)).toEqual(["image", "image", "text"]);
    expect(body.output_config.format.type).toBe("json_schema");
  });
  it.each(["refusal", "max_tokens", "schema_enforcement_failed"])("doesn't use an answer that ended in %s", async (stop) => {
    replies = [says('{"n":3}', stop)];
    await expect(model().ask(ask())).rejects.toBeInstanceOf(UnusableAnswer);
  });
  it("explains a missing or rejected key", async () => {
    await expect(model("").ready()).rejects.toThrow("AI_API_KEY");
    replies = [{ status: 401, body: { type: "error", error: { type: "authentication_error", message: "x" } } }];
    await expect(model().ask(ask())).rejects.toThrow("AI_API_KEY");
  });
});
