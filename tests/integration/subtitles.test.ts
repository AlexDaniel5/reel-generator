import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, it, expect, inject, vi } from "vitest";
import { prisma } from "@/lib/db";
import { liveVerticalRendersDone } from "@/lib/live/vertical";
import { startRender } from "@/lib/jobs/manager";
import { FFMPEG_PATH } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import { editAndRerenderClip, generateClipsFromSuggestions, getClip, getClipWords } from "@/server/services/clip-service";
import { deleteClip, renderVertical } from "@/server/services/live-service";
import { renderPreview } from "@/server/services/preview-service";
import type { Transcript } from "@/types";
import { until } from "./support/app";

vi.hoisted(() => {
  process.env.TRANSCRIPTION_PROVIDER = "local";
  process.env.TRANSCRIPTION_LOCAL_DIR = `${process.env.STORAGE_PATH}/speech`;
  process.env.FAKE_RECOGNIZER_LOG = `${process.env.STORAGE_PATH}/recognizer.log`;
});

/*
 * A video that flashes white and beeps at the same moments. The stand-in
 * recognizer hears the beeps, so in a finished reel every caption must appear on
 * the very frame of a flash, whichever part of the video the reel shows.
 */
const EVENTS = [1.2, 4.4, 9.68, 13.2, 17.08, 21.4];
const FPS = 25;
const storage = process.env.STORAGE_PATH!;
const log = process.env.FAKE_RECOGNIZER_LOG!;
const ffmpeg = (args: string[]) =>
  execFileSync(FFMPEG_PATH, ["-v", "error", "-y", ...args], { maxBuffer: 256 * 1024 * 1024 });

/** `soundFrom`: the audio track only begins this far into the video. */
function makeVideo(file: string, soundFrom = 0) {
  const on = (offset: number) => EVENTS.map((t) => `between(t+${offset},${t},${t + 0.3})`).join("+");
  ffmpeg([
    "-f", "lavfi", "-i", `color=black:s=320x180:r=${FPS}:d=24,drawbox=c=white:t=fill:enable='${on(0)}'`,
    "-itsoffset", String(soundFrom),
    "-f", "lavfi", "-i", `aevalsrc='0.6*sin(2*PI*880*t)*(${on(soundFrom)})':s=44100:d=${24 - soundFrom}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "250", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
  ]);
}

let projects = 0;
/** A project that has been analyzed, holding `video` and maybe a transcript. */
async function project(video: string, transcript?: Transcript) {
  const id = `subs${projects++}`;
  const key = `projects/${id}/source.mp4`;
  mkdirSync(path.join(storage, path.dirname(key)), { recursive: true });
  copyFileSync(video, path.join(storage, key));
  await prisma.project.create({
    data: {
      id, url: "u", status: "completed", category: "smash_ultimate",
      sourceVideo: { create: { storagePath: key, durationSec: 24, width: 320, height: 180, fps: FPS } },
      ...(transcript ? { transcript: { create: { data: JSON.stringify(transcript) } } } : {}),
    },
  });
  return id;
}

const settled = (id: string) =>
  until(() => getClip(id), (c) => c.status === "completed" || c.status === "failed");

async function reel(projectId: string, startSec: number, endSec: number, captionStyle = "classic") {
  const clip = await prisma.generatedClip.create({
    data: { projectId, title: "", startSec, endSec, captionStyle },
  });
  startRender(clip.id);
  return settled(clip.id);
}

const fileOf = (projectId: string, clipId: string) =>
  path.join(storage, "projects", projectId, "clips", `${clipId}.mp4`);

/** The frames on which a flash, and a caption, come up in a finished reel. */
function appearances(file: string) {
  const [w, h] = [108, 192];
  const video = ffmpeg(["-i", file, "-vf", `scale=${w}:${h}`, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
  const rising = (test: (frame: Buffer) => boolean) => {
    const at: number[] = [];
    let was = false;
    for (let i = 0; (i + 1) * w * h <= video.length; i++) {
      const is = test(video.subarray(i * w * h, (i + 1) * w * h));
      if (is && !was) at.push(i);
      was = is;
    }
    return at;
  };
  return {
    flashes: rising((f) => f[96 * w + 54]! > 200),
    captions: rising((f) => f.subarray(130 * w).some((v) => v < 120)),
  };
}

let video: string;
let lateSound: string;
beforeAll(() => {
  const bin = path.join(process.env.TRANSCRIPTION_LOCAL_DIR!, "runtime/bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(path.resolve("tests/integration/support/fake-recognizer.mjs"), path.join(bin, "sherpa-onnx-offline"));
  video = path.join(inject("fixtures"), "flash-beep.mp4");
  lateSound = path.join(inject("fixtures"), "flash-beep-late.mp4");
  makeVideo(video);
  makeVideo(lateSound, 3.5);
});
beforeEach(() => {
  writeFileSync(log, "");
  delete process.env.FAKE_RECOGNIZER_FAILS;
});

describe("subtitles come from the reel's own sound", () => {
  it("appear on the frame each word is spoken, and still do after the cut is edited", async () => {
    const id = await project(video); // analyzed without a transcript, like all gameplay was
    const clip = await reel(id, 3, 15);
    const first = appearances(fileOf(id, clip.id));
    expect(first.flashes).toHaveLength(3);
    expect(first.captions).toEqual(first.flashes);

    await editAndRerenderClip(clip.id, { start: 8.137, end: 22.4 });
    expect((await settled(clip.id)).status).toBe("completed");
    const edited = appearances(fileOf(id, clip.id));
    expect(edited.flashes).toHaveLength(4);
    expect(edited.captions).toEqual(edited.flashes);
  });

  it("stay in step when the sound starts later than the picture", async () => {
    const id = await project(lateSound);
    const clip = await reel(id, 0, 12);
    const { flashes, captions } = appearances(fileOf(id, clip.id));
    expect(flashes).toHaveLength(3); // the first one is silent
    expect(captions).toEqual(flashes.slice(1));
  });

  it("are added to vertical reels of live clips", async () => {
    const session = await prisma.liveSession.create({ data: { channel: "c", status: "live" } });
    const now = new Date();
    const storagePath = `projects/live/${session.id}/c.mp4`;
    mkdirSync(path.join(storage, path.dirname(storagePath)), { recursive: true });
    copyFileSync(video, path.join(storage, storagePath));
    const { id } = await prisma.liveClip.create({
      data: {
        sessionId: session.id, kind: "hype", title: "T", reason: "r", score: 70, peakAt: now, startAt: now,
        endAt: now, durationSec: 24, signals: "{}", chatSample: "[]", status: "ready", storagePath,
      },
    });
    await renderVertical(id);
    await liveVerticalRendersDone();
    const { verticalPath } = await prisma.liveClip.findUniqueOrThrow({ where: { id } });
    const { flashes, captions } = appearances(path.join(storage, verticalPath!));
    expect(flashes).toHaveLength(EVENTS.length);
    expect(captions).toEqual(flashes);

    const words = path.join(storage, `${storagePath}.speech.json`);
    expect(existsSync(words)).toBe(true);
    await deleteClip(id);
    expect(existsSync(words)).toBe(false);
  });
});

/** How many times the recognizer has been started. */
const listened = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;

describe("what was heard is remembered", () => {
  it("so a new style or a tighter cut isn't transcribed again, and stays in step", async () => {
    const id = await project(video);
    const clip = await reel(id, 3, 15);
    expect(listened()).toBe(1);

    await editAndRerenderClip(clip.id, { captionStyle: "bold", captionLook: { size: "small" }, start: 4.1, end: 14 });
    expect((await settled(clip.id)).status).toBe("completed");
    expect(listened()).toBe(1);
    const { flashes, captions } = appearances(fileOf(id, clip.id));
    expect(flashes).toHaveLength(3);
    expect(captions).toEqual(flashes);
  });

  it("but words outside what was heard are listened for", async () => {
    const id = await project(video);
    await reel(id, 3, 8);
    const longer = await reel(id, 3, 18);
    expect(listened()).toBe(2);
    expect(appearances(fileOf(id, longer.id)).captions).toHaveLength(4);
  });

  it("and forgotten when the video is replaced or the notes are damaged", async () => {
    const id = await project(video);
    const source = path.join(storage, `projects/${id}/source.mp4`);
    await reel(id, 3, 8);
    utimesSync(source, new Date(), new Date(Date.now() - 86_400_000));
    await reel(id, 3, 8, "bold");
    expect(listened()).toBe(2);
    writeFileSync(`${source}.speech.json`, "{ half a fi");
    expect((await reel(id, 3, 8, "highlight")).status).toBe("completed");
    expect(listened()).toBe(3);
  });

  it("and two reels of the same moment, asked for at once, listen once", async () => {
    const id = await project(video);
    const reels = await Promise.all([reel(id, 3, 8), reel(id, 3, 8, "bold")]);
    expect(reels.map((c) => c.status)).toEqual(["completed", "completed"]);
    expect(listened()).toBe(1);
  });
});

describe("the last word", () => {
  it("is heard and shown whole, though the clip was to end in the middle of it", async () => {
    const id = await project(video);
    const clip = await reel(id, 3, 9.86); // a word from 9.68 to 9.99
    expect(clip).toMatchObject({ start: 3, end: 9.86, note: "Ends 0.3 s later, so the last word is whole." });
    const { durationSec } = await probeVideo(fileOf(id, clip.id));
    expect(durationSec).toBeGreaterThan(7.1);
    expect(durationSec).toBeLessThan(7.3); // but no longer than it takes
    expect(appearances(fileOf(id, clip.id)).captions).toHaveLength(2);
  });

  it("isn't the mere beginning of what comes after the clip", async () => {
    const id = await project(video);
    const clip = await reel(id, 3, 9.76);
    const { durationSec } = await probeVideo(fileOf(id, clip.id));
    expect(durationSec).toBeLessThan(6.7);
    expect(appearances(fileOf(id, clip.id))).toEqual({ flashes: [35], captions: [35] });
  });
});

describe("words can be checked and corrected", () => {
  const dir = process.env.TRANSCRIPTION_LOCAL_DIR!;
  const denoiser = path.join(dir, "runtime/bin/sherpa-onnx-offline-denoiser");
  beforeAll(() => {
    copyFileSync(path.resolve("tests/integration/support/fake-denoiser.mjs"), denoiser);
    mkdirSync(path.join(dir, "cleaner"), { recursive: true });
    writeFileSync(path.join(dir, "cleaner/gtcrn_simple.onnx"), "");
    process.env.FAKE_DENOISER_REMOVES = "3"; // the first is before the clip
  });
  afterAll(() => rmSync(denoiser));

  it("without ever listening to the clip again, and with the others staying in step", async () => {
    const id = await project(video);
    const clip = await reel(id, 3, 15);
    expect(clip.note).toBe("1 word of the subtitles may be wrong. You can check under Edit.");
    expect(listened()).toBe(2); // once more, to find that out

    const before = await getClipWords(clip.id);
    expect(before.words.map((w) => [w.text, w.doubt?.why])).toEqual([
      ["beep", undefined],
      ["beep", "heard differently"],
      ["beep", undefined],
    ]);

    // Take the second one away: two captions are left, each still on its own flash.
    const { start, heard } = before.words[1]!;
    await editAndRerenderClip(clip.id, { wordFixes: [{ start, heard, text: "" }] });
    expect(await settled(clip.id)).toMatchObject({ status: "completed", note: null });
    const { flashes, captions } = appearances(fileOf(id, clip.id));
    expect(captions).toEqual([flashes[0], flashes[2]]);

    // It stays corrected in another style and another cut, until it is taken back.
    await editAndRerenderClip(clip.id, { captionStyle: "bold", start: 3.5 });
    const styled = await settled(clip.id);
    expect(styled.wordFixes).toEqual([{ start, heard, text: "" }]);
    expect(appearances(fileOf(id, clip.id)).captions).toHaveLength(2);
    expect((await getClipWords(clip.id)).words[1]).toMatchObject({ text: "", checked: true });

    await editAndRerenderClip(clip.id, { wordFixes: [] });
    await settled(clip.id);
    expect(appearances(fileOf(id, clip.id)).captions).toHaveLength(3);
    expect(listened()).toBe(2);
  });
});

describe("adjustments to the captions", () => {
  it("are kept with the clip, and only a different look makes another one", async () => {
    const id = await project(video);
    const s = await prisma.clipSuggestion.create({
      data: { projectId: id, startSec: 3, endSec: 8, title: "", hook: "", score: 1, reason: "", transcriptPreview: "" },
    });
    const make = async (look: object) => (await generateClipsFromSuggestions(id, [s.id], "classic", look))[0]!;
    const plain = await make({});
    expect((await make({ size: "medium", color: "auto" })).id).toBe(plain.id);
    const green = await make({ color: "green", position: "top" });
    expect(green.id).not.toBe(plain.id);
    expect((await settled(green.id)).captionLook).toEqual({ color: "green", position: "top" });
    await settled(plain.id);
    // Nothing below the video: the captions moved up.
    expect(appearances(fileOf(id, green.id)).captions).toEqual([]);

    // Another edit leaves them as they are; an explicit one replaces them.
    expect((await editAndRerenderClip(green.id, { title: "T" })).captionLook).toEqual({ color: "green", position: "top" });
    expect((await editAndRerenderClip(green.id, { captionLook: {} })).captionLook).toEqual({});
    expect((await settled(green.id)).status).toBe("completed");
  });
});

describe("the preview", () => {
  const ask = { start: 6, end: 15, title: "", captionStyle: "classic" as const, look: {} };
  it("shows the clip from its first words, in step, and leaves only the words behind", async () => {
    const id = await project(video);
    const file = path.join(inject("fixtures"), "preview.mp4");
    writeFileSync(file, (await renderPreview(id, ask)).video);
    const { flashes, captions } = appearances(file);
    expect(flashes).toHaveLength(2); // 9.68 s and 13.2 s, not the silence from 6 s
    expect(flashes[0]).toBeLessThan(10);
    expect(captions).toEqual(flashes);
    expect(await prisma.generatedClip.count({ where: { projectId: id } })).toBe(0);

    await reel(id, 6, 15);
    expect(listened()).toBe(1);
  });
  it("is refused for a missing video, an impossible range, or once nobody waits for it", async () => {
    const id = await project(video);
    await expect(renderPreview("nope", ask)).rejects.toMatchObject({ status: 404 });
    await expect(renderPreview(id, { ...ask, start: 30, end: 40 })).rejects.toMatchObject({ status: 400 });
    await expect(renderPreview(id, ask, AbortSignal.abort())).rejects.toMatchObject({ status: 400 });
    expect(listened()).toBe(0);
  });
});

describe("a video nobody speaks in", () => {
  it.each([
    ["has no sound", ["-an"]],
    ["is silent", ["-f", "lavfi", "-i", "anullsrc=r=44100", "-map", "0:v", "-map", "1:a", "-shortest"]],
  ])("still becomes a reel, without subtitles, when it %s", async (_n, extra) => {
    const file = path.join(inject("fixtures"), `mute${extra.length}.mp4`);
    const [input, output] = extra[0] === "-an" ? [[], extra] : [extra.slice(0, 4), extra.slice(4)];
    ffmpeg(["-i", video, ...input, ...output, "-c:v", "copy", file]);
    const id = await project(file);
    const clip = await reel(id, 3, 8);
    expect(clip).toMatchObject({ status: "completed", error: null });
    expect(appearances(fileOf(id, clip.id))).toEqual({ flashes: [35], captions: [] });
  });
});

describe("subtitles can be turned off", () => {
  it("for one reel, which then isn't transcribed at all", async () => {
    const id = await project(video);
    const clip = await reel(id, 3, 8, "none");
    expect(clip.status).toBe("completed");
    expect(appearances(fileOf(id, clip.id))).toEqual({ flashes: [35], captions: [] });
    expect(readFileSync(log, "utf8")).toBe("");
  });

  it("by default, with SUBTITLES_ENABLED=0", async () => {
    vi.resetModules();
    vi.stubEnv("SUBTITLES_ENABLED", "0");
    expect((await import("@/lib/config")).config.render.captionStyle).toBe("none");
    vi.stubEnv("SUBTITLES_ENABLED", "");
    vi.resetModules();
    expect((await import("@/lib/config")).config.render.captionStyle).toBe("classic");
    vi.unstubAllEnvs();
  });
});

describe("when transcription fails", () => {
  const stored: Transcript = {
    text: "stored", durationSec: 24, segments: [{ text: "stored", start: 5, end: 5.5 }],
  };

  it("falls back to the words the analysis read", async () => {
    process.env.FAKE_RECOGNIZER_FAILS = "1";
    const id = await project(video, stored);
    const clip = await reel(id, 3, 8);
    expect(clip.status).toBe("completed");
    expect(appearances(fileOf(id, clip.id)).captions).toEqual([50]);
  });

  it("reports it, rather than delivering a reel that lost its subtitles", async () => {
    process.env.FAKE_RECOGNIZER_FAILS = "1";
    const clip = await reel(await project(video), 3, 8);
    expect(clip).toMatchObject({ status: "failed", error: "The speech could not be transcribed." });
  });
});
