import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, inject } from "vitest";

/** Give each test file its own database and storage, before app code reads env. */
const dir = mkdtempSync(path.join(os.tmpdir(), "reel-int-file-"));
copyFileSync(path.join(inject("fixtures"), "template.db"), path.join(dir, "test.db"));

Object.assign(process.env, {
  DATABASE_URL: `file:${path.join(dir, "test.db")}`,
  STORAGE_PATH: path.join(dir, "storage"),
  VIDEO_SOURCE_PROVIDER: "ytdlp",
  YTDLP_PATH: path.resolve("tests/integration/support/fake-ytdlp.mjs"),
  FAKE_YTDLP_VIDEO: path.join(inject("fixtures"), "source.mp4"),
  FAKE_YTDLP_LOG: path.join(dir, "ytdlp-calls.log"),
  TRANSCRIPTION_PROVIDER: "mock",
  TRANSCRIPTION_API_KEY: "",
  CLIP_PROVIDER: "mock",
  CLIP_MIN_SECONDS: "10",
  CLIP_MAX_SECONDS: "30",
  VIDEO_FRAMING: "fit", // text on a plain band is the easiest to measure
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
