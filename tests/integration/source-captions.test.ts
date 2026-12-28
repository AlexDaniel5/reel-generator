import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { startRender } from "@/lib/jobs/manager";
import { LocalTranscriptionProvider } from "@/lib/transcription/local-provider";
import { resolveTranscript } from "@/lib/transcription/resolve";
import { FFMPEG_PATH, runFfprobe } from "@/lib/video/ffmpeg";
import { FONTS_DIR } from "@/lib/video/fonts";
import { probeVideo } from "@/lib/video/metadata";
import { readScreen, type Strip } from "@/lib/video/screen-text";
import { getClip } from "@/server/services/clip-service";
import { renderPreview } from "@/server/services/preview-service";
import { until } from "./support/app";

/** A sentence, two words a second. Each word is a beep of its own pitch. */
const WORDS =
  "early mornings give you softer lighting and usually fewer crowds which means a bigger chance of clean shots without waiting".split(" ");
const LENGTH = WORDS.length / 2 + 0.5;

vi.hoisted(() => {
  process.env.TRANSCRIPTION_PROVIDER = "local";
  process.env.TRANSCRIPTION_LOCAL_DIR = `${process.env.STORAGE_PATH}/speech`;
  process.env.FAKE_RECOGNIZER_LOG = `${process.env.STORAGE_PATH}/recognizer.log`;
});
process.env.FAKE_RECOGNIZER_WORDS = WORDS.join(" ");

const storage = process.env.STORAGE_PATH!;
const fixture = (name: string) => path.join(inject("fixtures"), name);
const ffmpeg = (args: string[]) => execFileSync(FFMPEG_PATH, ["-v", "error", "-y", ...args]);

const ass = (t: number) => `0:00:${t.toFixed(2).padStart(5, "0")}`;
/** The sentence, four words at a time, painted into the lower part of the picture. */
function paint(file: string, size: number) {
  const lines = WORDS.flatMap((_, i) =>
    i % 4 === 0 ? [`Dialogue: 0,${ass(i / 2)},${ass(i / 2 + 2)},S,,0,0,0,,${WORDS.slice(i, i + 4).join(" ")}`] : [],
  );
  const subs = file.replace(/\.mp4$/, ".ass");
  writeFileSync(
    subs,
    `[Script Info]\nPlayResX: 1280\nPlayResY: 720\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,BackColour,OutlineColour,BorderStyle,Outline,Alignment,MarginV\n` +
      `Style: S,Montserrat SemiBold,${size},&H00FFFFFF,&H00000000,&H00000000,3,4,2,120\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n${lines.join("\n")}\n`,
  );
  make(file, `subtitles=filename='${subs}':fontsdir='${FONTS_DIR}'`);
}
function make(file: string, filter = "null") {
  const beeps = WORDS.map((_, i) => `sin(2*PI*${300 + 100 * i}*t)*between(t,${i / 2 + 0.05},${i / 2 + 0.4})`).join("+");
  ffmpeg([
    // Grey, with a sign that has nothing to do with what is said.
    "-f", "lavfi", "-i", `gradients=s=1280x720:r=25:d=${LENGTH}:c0=0x707880:c1=0x404850:speed=0.01:seed=7`,
    "-f", "lavfi", "-i", `aevalsrc='0.6*(${beeps})':s=44100:d=${LENGTH}`,
    "-vf", filter, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
  ]);
}

let projects = 0;
/** The height of a line of each project's own captions, as a share of the picture's. */
const lineHeights = new Map<string, number>();
async function project(video: string) {
  const id = `own${projects++}`;
  const key = `projects/${id}/source.mp4`;
  mkdirSync(path.join(storage, path.dirname(key)), { recursive: true });
  copyFileSync(video, path.join(storage, key));
  lineHeights.set(id, video === large ? 0.064 : 0.026);
  await prisma.project.create({
    data: {
      id, url: "u", status: "completed", category: "smash_ultimate",
      sourceVideo: { create: { storagePath: key, durationSec: LENGTH, width: 1280, height: 720, fps: 25 } },
    },
  });
  return id;
}
async function reel(projectId: string, look?: object, captionStyle = "classic") {
  const { id } = await prisma.generatedClip.create({
    data: { projectId, title: "", startSec: 0, endSec: 10, captionStyle, captionLook: look && JSON.stringify(look) },
  });
  startRender(id);
  const clip = await until(() => getClip(id), (c) => c.status === "completed" || c.status === "failed");
  expect(clip.status).toBe("completed");
  return { clip, text: await textIn(path.join(storage, "projects", projectId, "clips", `${id}.mp4`), lineHeights.get(projectId)!) };
}

/**
 * Read a finished reel: the words on the picture, and those in the band below it.
 * Each part is read on its own and enlarged, so that small captions would be seen.
 */
async function textIn(file: string, lineHeight: number) {
  const read = async (name: string, y: number, height: number, strip: Strip) => {
    const part = file.replace(/\.mp4$/, `.${name}.mp4`);
    ffmpeg(["-i", file, "-an", "-vf", `crop=1080:${height}:0:${y},scale=1620:-2`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", part]);
    const samples = await readScreen(part, { start: 0.25, end: 9.5 }, 1, strip);
    return samples.map((s) => s.lines.flatMap((l) => l.text.toLowerCase().split(" ")).filter((w) => WORDS.includes(w)).length);
  };
  return { onPicture: await read("picture", 656, 608, { y0: 0.66, y1: 0.94, lineHeight }), below: await read("band", 1264, 400, { y0: 0, y1: 1, lineHeight: 0.13 }) };
}
const present = (counts: number[]) => counts.filter((n) => n > 0).length / counts.length;

let small: string;
let large: string;
beforeAll(() => {
  const bin = path.join(process.env.TRANSCRIPTION_LOCAL_DIR!, "runtime/bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(path.resolve("tests/integration/support/fake-recognizer.mjs"), path.join(bin, "sherpa-onnx-offline"));
  small = fixture("own-small.mp4");
  large = fixture("own-large.mp4");
  paint(small, 26);
  paint(large, 60);
});
afterEach(() => vi.unstubAllEnvs());

describe("a video that already has captions in the picture", () => {
  it("keeps them, and gets no second set, if they can be read in the reel", async () => {
    const { clip, text } = await reel(await project(large));
    expect(present(text.onPicture)).toBe(1);
    expect(present(text.below)).toBe(0);
    expect(clip.note).toMatch(/already shows captions/);
  });

  it("has them replaced if they are too small", async () => {
    const id = await project(small);
    const { clip, text } = await reel(id);
    expect(text.onPicture).toEqual(text.onPicture.map(() => 0));
    expect(present(text.below)).toBeGreaterThan(0.8);
    expect(clip.note).toMatch(/too small to read on a phone, were replaced/);

    // What was read is remembered: another style doesn't look at the video again.
    const notes = path.join(storage, `projects/${id}/source.mp4.screen.json`);
    const { mtimeMs } = statSync(notes);
    const again = await reel(id, undefined, "bold");
    expect(present(again.text.onPicture)).toBe(0);
    expect(statSync(notes).mtimeMs).toBe(mtimeMs);
  });

  it("is treated as its owner says instead, if they say", async () => {
    const replaced = await reel(await project(large), { existing: "replace" });
    expect(present(replaced.text.onPicture)).toBe(0);
    expect(present(replaced.text.below)).toBeGreaterThan(0.8);

    const id = await project(small);
    const kept = await reel(id, { existing: "keep" });
    expect(present(kept.text.below)).toBe(0);
    const ask = { start: 0, end: 10, title: "", captionStyle: "classic" as const };
    expect((await renderPreview(id, { ...ask, look: { existing: "keep" } })).note).toMatch(/already shows captions/);
    expect((await renderPreview(id, { ...ask, look: {} })).note).toMatch(/were replaced/);
  });

  it("is left as it is when subtitles are off", async () => {
    const { clip, text } = await reel(await project(small), undefined, "none");
    // This also shows that small captions left in a reel would be noticed above.
    expect(present(text.onPicture)).toBe(1);
    expect(clip.note).toBeNull();
  });

  it.each([
    ["crop", { y0: 0.66, y1: 0.94, lineHeight: 0.064 }],
    ["blur", { y0: 0.6, y1: 0.84, lineHeight: 0.048 }],
  ])("never shows both sets when its sides are cut off (%s)", async (framing, whereTheirsWere) => {
    vi.stubEnv("VIDEO_FRAMING", framing);
    vi.resetModules();
    const { prepareSubtitles } = await import("@/lib/video/subtitles");
    const { renderClip } = await import("@/lib/video/render");
    const metadata = await probeVideo(large);
    const clip = { start: 0, end: 10 };
    const { note, ...subtitles } = await prepareSubtitles({
      sourcePath: large, metadata, clip, stored: null, style: "classic", look: { position: "top" },
      transcriber: new LocalTranscriptionProvider(process.env.TRANSCRIPTION_LOCAL_DIR!),
    });
    expect(note).toMatch(/cut off at the sides, were replaced/);
    const file = fixture(`own-${framing}.mp4`);
    await renderClip({ sourcePath: large, metadata, ...subtitles, ...clip, title: "", captionStyle: "classic", look: { position: "top" }, outputPath: file });
    const words = async (video: string, strip: Strip) =>
      (await readScreen(video, { start: 0.25, end: 9.5 }, 1, strip)).map(
        (s) => s.lines.flatMap((l) => l.text.toLowerCase().split(" ")).filter((w) => WORDS.includes(w)).length,
      );
    const theirs = { y0: 0.66, y1: 0.94, lineHeight: 0.064 };
    expect(present(await words(large, theirs))).toBe(1); // where they were
    expect(present(await words(file, whereTheirsWere))).toBe(0);
    expect(present(await words(file, { y0: 0.06, y1: 0.4, lineHeight: 0.035 }))).toBeGreaterThan(0.8); // ours
  });
});

describe("a video without captions", () => {
  it("gets ours, and nothing in it is touched", async () => {
    const plain = fixture("own-none.mp4");
    make(plain);
    const { clip, text } = await reel(await project(plain));
    expect(present(text.below)).toBeGreaterThan(0.8);
    expect(clip.note).toBeNull();
  });
});

describe("a subtitle track inside the video file", () => {
  const withTracks = (name: string, tracks: { text: string; language: string; forced?: boolean }[]) => {
    const file = fixture(`${name}.mkv`);
    const inputs = tracks.flatMap(({ text }, i) => {
      const srt = fixture(`${name}-${i}.srt`);
      writeFileSync(srt, `1\n00:00:00,000 --> 00:00:03,000\n${text}\n\n2\n00:00:03,000 --> 00:00:06,000\n[music]\n`);
      return ["-i", srt];
    });
    ffmpeg([
      "-i", small, ...inputs, "-map", "0", ...tracks.flatMap((_, i) => ["-map", `${i + 1}`]), "-c", "copy", "-c:s", "srt",
      ...tracks.flatMap((t, i) => [`-metadata:s:s:${i}`, `language=${t.language}`, `-disposition:s:${i}`, t.forced ? "forced" : "0"]),
      file,
    ]);
    return file;
  };
  const deaf = { name: "x", canTranscribeSpeech: false, transcribe: () => Promise.reject(new Error("not needed")) };

  it("is read instead of transcribing the whole video", async () => {
    const file = withTracks("tracks", [
      { text: "los madrugadores tienen suerte", language: "spa" },
      { text: "only this sign", language: "eng", forced: true },
      { text: "early mornings give you softer lighting", language: "eng" },
    ]);
    const transcript = await resolveTranscript({ localPath: file }, 6, deaf);
    expect(transcript.text).toBe("early mornings give you softer lighting [music]");
    expect(transcript.source).toBe("uploaded");
  });
  it("in another language isn't used", async () => {
    const file = withTracks("foreign", [{ text: "los madrugadores", language: "spa" }]);
    await expect(resolveTranscript({ localPath: file }, 6, deaf)).rejects.toMatchObject({ code: "NO_CAPTIONS" });
  });
  it("doesn't end up in the reel, where a player would show it as a second set", async () => {
    const { renderClip } = await import("@/lib/video/render");
    const file = withTracks("carried", [{ text: "early mornings", language: "eng" }]);
    const out = fixture("carried.mp4");
    await renderClip({
      sourcePath: file, metadata: await probeVideo(file), transcript: null, start: 0, end: 3, title: "", captionStyle: "none", outputPath: out,
    });
    const { stdout } = await runFfprobe(["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out]);
    expect(stdout.trim().split("\n").sort()).toEqual(["audio", "video"]);
  });
});
