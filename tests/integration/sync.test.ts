import { execFileSync } from "node:child_process";
import path from "node:path";
import { beforeAll, describe, it, expect, inject } from "vitest";
import { FFMPEG_PATH } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";

/*
 * A clapperboard: the picture flashes white, a beep sounds and a word is spoken,
 * all at 20.4s. In the finished clip the three must still coincide.
 */
const EVENT = 20.4;
const FPS = 25;
const source = path.join(inject("fixtures"), "clapper.mp4");

const ffmpeg = (args: string[]) =>
  execFileSync(FFMPEG_PATH, ["-v", "error", "-y", ...args], { maxBuffer: 256 * 1024 * 1024 });

beforeAll(() => {
  const during = `between(t,${EVENT},${EVENT + 0.3})`;
  ffmpeg([
    "-f", "lavfi", "-i", `color=black:s=320x180:r=${FPS}:d=40,drawbox=c=white:t=fill:enable='${during}'`,
    "-f", "lavfi", "-i", `aevalsrc='0.6*sin(2*PI*880*t)*${during}':s=44100:d=40`,
    // Keyframes 10s apart, as in real downloads: seeking must not snap to one.
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "250", "-keyint_min", "250", "-sc_threshold", "0",
    "-pix_fmt", "yuv420p", "-c:a", "aac", source,
  ]);
});

/** When the flash, the beep and the caption first appear in the finished file. */
async function measure(start: number) {
  const outputPath = path.join(process.env.STORAGE_PATH!, `sync-${start}.mp4`);
  await renderClip({
    sourcePath: source,
    metadata: await probeVideo(source),
    transcript: {
      text: "Clap", durationSec: 40,
      segments: [{ text: "Clap", start: EVENT, end: EVENT + 0.5, words: [{ text: "Clap", start: EVENT, end: EVENT + 0.5 }] }],
    },
    start, end: 21.4, title: "", captionStyle: "bold", outputPath,
  });

  const w = 108;
  const h = 192;
  const video = ffmpeg(["-i", outputPath, "-vf", `scale=${w}:${h}`, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
  const firstFrame = (test: (frame: Buffer) => boolean) => {
    for (let i = 0; (i + 1) * w * h <= video.length; i++) {
      if (test(video.subarray(i * w * h, (i + 1) * w * h))) return i / FPS;
    }
    return NaN;
  };
  const audio = ffmpeg(["-i", outputPath, "-ac", "1", "-ar", "44100", "-f", "s16le", "-"]);
  let beep = 0;
  while (beep * 2 < audio.length && Math.abs(audio.readInt16LE(beep * 2)) < 3000) beep++;
  return {
    flash: firstFrame((f) => f[96 * w + 54]! > 200), // centre of the picture
    caption: firstFrame((f) => f.subarray(130 * w).some((v) => v < 100)), // band below it
    beep: beep / 44100,
  };
}

describe("picture, sound and captions stay in step", () => {
  // Starts just after a keyframe (at 10s), far from one, and between two frames.
  it.each([10.04, 18.7, 19.333, 19.341])("clip starting at %fs", async (start) => {
    const at = await measure(start);
    const expected = EVENT - start;
    expect(at.caption).toBe(at.flash); // the very same frame
    expect(Math.abs(at.flash - expected)).toBeLessThanOrEqual(0.5 / FPS + 0.001); // the nearest one
    expect(Math.abs(at.beep - expected)).toBeLessThan(0.005);
  });
});
