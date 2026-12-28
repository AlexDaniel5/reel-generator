import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, it, expect, inject } from "vitest";
import { planChunks } from "@/lib/transcription/audio";
import { OpenAiTranscriptionProvider } from "@/lib/transcription/openai-provider";
import { FFMPEG_PATH } from "@/lib/video/ffmpeg";

/** 60s of tone with a second of silence at 9, 19, 29, … so cuts have somewhere to go. */
const video = path.join(inject("fixtures"), "tone-with-pauses.mp4");
let server: Server;
let base: string;
let uploads: number[] = [];
let failures: number[] = [];

beforeAll(async () => {
  execFileSync(FFMPEG_PATH, [
    "-y", "-f", "lavfi", "-i", "color=black:s=64x64:r=5:d=60",
    "-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,10),9),0.5*sin(440*2*PI*t),0)':d=60",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", video,
  ], { stdio: "pipe" });
  server = createServer((req, res) => {
    let size = 0;
    req.on("data", (d: Buffer) => (size += d.length));
    req.on("end", () => {
      const status = failures.shift() ?? 200;
      if (status === 200) uploads.push(size);
      const n = uploads.length;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 200
        ? JSON.stringify({
            text: `part${n}`, language: "english",
            words: [{ word: `part${n}`, start: 1, end: 1.5 }],
            segments: [{ text: `part${n}`, start: 1, end: 1.5 }],
          })
        : "{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());
beforeEach(() => {
  uploads = [];
  failures = [];
});
const provider = (chunkSec?: number) => new OpenAiTranscriptionProvider("key", base, "m", chunkSec);

describe("Whisper transcription", () => {
  it("sends short audio in one request", async () => {
    const t = await provider().transcribe(video);
    expect(uploads).toHaveLength(1);
    expect(t.segments[0]!.words).toEqual([{ text: "part1", start: 1, end: 1.5 }]);
  });

  it("transcribes only the requested stretch, with times on the video's clock", async () => {
    const whole = await provider().transcribe(video);
    const t = await provider().transcribe(video, { start: 30, end: 42.5 });
    expect(uploads[1]).toBeLessThan(uploads[0]! / 3);
    expect(t.segments[0]!.words).toEqual([{ text: "part2", start: 31, end: 31.5 }]);
    expect(whole.segments[0]!.start).toBe(1);
  });

  it("sends long audio in pieces cut at silences, with times on the original clock", async () => {
    const t = await provider(25).transcribe(video);
    const starts = t.segments.map((s) => s.start - 1);
    expect(starts[0]).toBe(0);
    expect(starts).toHaveLength(uploads.length);
    for (const cut of starts.slice(1)) expect(cut % 10).toBeGreaterThan(9); // inside a pause
    expect(t.text).toBe(uploads.map((_, i) => `part${i + 1}`).join(" "));
    expect(t.durationSec).toBeCloseTo(60, 0);
  });

  it("retries when the service is briefly busy", async () => {
    failures = [503, 429];
    expect((await provider().transcribe(video)).text).toBe("part1");
  });

  it("doesn't retry a rejected key, and says which setting to check", async () => {
    failures = [401, 401];
    await expect(provider().transcribe(video)).rejects.toThrow(/TRANSCRIPTION_API_KEY/);
    expect(failures).toHaveLength(1);
  });
});

describe("planChunks", () => {
  it("covers a three hour video without gaps, each piece far below the 25 MB limit", () => {
    const chunks = planChunks(3 * 3600, [{ start: 1190, end: 1192 }], 20 * 60);
    expect(chunks[0]).toEqual({ start: 0, end: 1191 });
    chunks.slice(1).forEach((c, i) => expect(c.start).toBe(chunks[i]!.end));
    expect(chunks.at(-1)!.end).toBe(3 * 3600);
    for (const c of chunks) expect(((c.end - c.start) * 48_000) / 8).toBeLessThan(8_000_000);
  });
});
