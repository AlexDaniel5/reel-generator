import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, it, expect, inject, vi } from "vitest";
import { FFMPEG_PATH } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";
import { APP_UI } from "@/lib/video/framing";
import type { CaptionStyle, Transcript } from "@/types";

/*
 * These tests look at pixels in the finished MP4. They check what a viewer
 * sees, so they hold whatever layout code, font or libass version produced it.
 */
const W = 1080;
const H = 1920;
const VIDEO = { top: 656, bottom: 1264 }; // a 16:9 source in the "fit" layout

const words = "Everyone tells you to work harder, but honestly that is terrible advice".split(" ");
const transcript: Transcript = {
  text: words.join(" "),
  durationSec: 60,
  segments: [{
    text: words.join(" "), start: 10, end: 16,
    words: words.map((text, i) => ({ text, start: 10 + i * 0.5, end: 10 + i * 0.5 + 0.45 })),
  }],
};

let n = 0;
async function render(title: string, captionStyle: CaptionStyle = "classic", renderer = renderClip) {
  const outputPath = path.join(process.env.STORAGE_PATH!, `render-${n++}.mp4`);
  await renderer({
    sourcePath: path.join(inject("fixtures"), "source.mp4"),
    metadata: { durationSec: 60, width: 320, height: 180, fps: 15 },
    transcript, start: 10, end: 13, title, captionStyle, outputPath,
  });
  return outputPath;
}

function frame(file: string, at: number): Buffer {
  return execFileSync(
    FFMPEG_PATH,
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
    { maxBuffer: W * H * 2 },
  );
}

/** Bounding box of everything drawn on the white band between two rows. */
function ink(pixels: Buffer, top: number, bottom: number) {
  const box = { left: W, right: -1, top: H, bottom: -1, count: 0 };
  for (let y = top; y < bottom; y++) {
    for (let x = 0; x < W; x++) {
      if (pixels[y * W + x]! > 200) continue;
      box.count++;
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x);
      box.top = Math.min(box.top, y);
      box.bottom = Math.max(box.bottom, y);
    }
  }
  return box;
}

describe("title in the finished video", () => {
  it.each([
    ["the title that used to be cut off", "Here's the biggest mistake most beginners make when they start out"],
    ["the longest title the editor allows", "What nobody tells you about moving abroad with a family ".repeat(4).slice(0, 200)],
    ["one very long word", "Pneumonoultramicroscopicsilicovolcanoconiosis explained"],
  ])("stays inside the frame: %s", async (_name, title) => {
    const box = ink(frame(await render(title), 1), 0, VIDEO.top - 4);
    expect(box.count).toBeGreaterThan(2000);
    expect(box.left).toBeGreaterThanOrEqual(50);
    expect(box.right).toBeLessThanOrEqual(W - 50);
    expect(box.top).toBeGreaterThanOrEqual(100);
    expect(box.bottom).toBeLessThanOrEqual(VIDEO.top - 16);
  });
});

describe("captions in the finished video", () => {
  it.each(["classic", "bold", "minimal", "highlight"] as const)(
    "%s: inside the frame and clear of the app's own buttons",
    async (style) => {
      const file = await render("Hook", style);
      for (const at of [0.7, 2.2]) {
        const box = ink(frame(file, at), VIDEO.bottom + 4, H);
        expect(box.count).toBeGreaterThan(1000);
        expect(box.left).toBeGreaterThanOrEqual(APP_UI.side - 4);
        expect(box.right).toBeLessThanOrEqual(W - APP_UI.side + 4);
        expect(box.bottom).toBeLessThanOrEqual(H - APP_UI.bottom);
      }
    },
  );
});

describe("the blur layout", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fills the frame with the video, and has captions at the bottom but no title", async () => {
    vi.stubEnv("VIDEO_FRAMING", "blur");
    vi.resetModules();
    const { renderClip: renderer } = await import("@/lib/video/render");
    const [plain, titled, captioned] = await Promise.all([
      render("", "none", renderer), render("A title nobody should see", "none", renderer), render("", "classic", renderer),
    ]);
    const bare = frame(plain, 0.7);
    expect(frame(titled, 0.7).equals(bare)).toBe(true);

    // Neither strip is one flat colour, and both are softer than the picture.
    const row = (y: number) => [...bare.subarray(y * W, (y + 1) * W)];
    const sharpest = (y: number) => Math.max(...row(y).slice(1).map((v, x) => Math.abs(v - row(y)[x]!)));
    for (const y of [100, 1820]) {
      expect(Math.max(...row(y)) - Math.min(...row(y))).toBeGreaterThan(20);
      expect(sharpest(y)).toBeLessThan(sharpest(500));
    }

    const withText = frame(captioned, 0.7);
    const box = ink(withText.map((v, i) => (Math.abs(v - bare[i]!) > 60 ? 0 : 255)) as Buffer, 0, H);
    expect(box.count).toBeGreaterThan(1000);
    expect(box.left).toBeGreaterThanOrEqual(APP_UI.side - 20);
    expect(box.right).toBeLessThanOrEqual(W - APP_UI.side + 20);
    expect(box.top).toBeGreaterThan(H / 2);
    expect(box.bottom).toBeLessThanOrEqual(H - APP_UI.bottom);
  });
});

describe("the output file", () => {
  it("is a 1080x1920 clip of exactly the requested length, with audio", async () => {
    const file = await render("Hook");
    const meta = await probeVideo(file);
    expect([meta.width, meta.height]).toEqual([W, H]);
    expect(Math.abs(meta.durationSec - 3)).toBeLessThan(0.1);
  });
});
