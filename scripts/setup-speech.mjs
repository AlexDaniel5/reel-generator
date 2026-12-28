/**
 * Install local speech-to-text for subtitles: the sherpa-onnx runtime, the
 * Parakeet Ultra model (Moondream, from NVIDIA's Parakeet; CC BY 4.0), the Silero
 * voice detector (MIT), the GTCRN noise remover (MIT) and NVIDIA's Nemotron 3 speaker
 * model (OpenMDW), all inside bin/speech (gitignored; delete the folder to remove everything).
 * Downloads 610 MB, takes 780 MB of disk, and runs on the CPU. Run it again after an
 * update: only what changed is fetched.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const PARTS = [
  {
    folder: "runtime",
    label: "sherpa-onnx (40 MB)",
    url: `${RELEASES}/v2.0.4/sherpa-onnx-v2.0.4-linux-x64-shared-no-tts.tar.bz2`,
    sha256: "cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327",
    only: [
      "*/bin/sherpa-onnx-offline",
      "*/bin/sherpa-onnx-offline-denoiser",
      "*/bin/sherpa-onnx-vad",
      "*/lib/*",
    ],
  },
  {
    folder: "model",
    label: "the Parakeet Ultra speech model (465 MB)",
    url: `${RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8.tar.bz2`,
    sha256: "daf0c8a415d98707b4d0815387d9fce02449725710f7447062578a5dd823d50b",
    only: ["*.onnx", "*.weights", "*/tokens.txt", "*/ort.config", "*/README.md"],
  },
  {
    folder: "vad",
    label: "the Silero voice detector (1 MB)",
    url: `${RELEASES}/asr-models/silero_vad.onnx`,
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
    file: "silero_vad.onnx",
  },
  {
    folder: "cleaner",
    label: "the GTCRN noise remover (1 MB), to listen a second time",
    url: `${RELEASES}/speech-enhancement-models/gtcrn_simple.onnx`,
    sha256: "e77603ac0c23dac3227dd2d7135b3a585cbee2679048aecfa886657d3ae1b534",
    file: "gtcrn_simple.onnx",
  },
  {
    folder: "speakers",
    label: "the Nemotron speaker model (65 MB)",
    url: `${RELEASES}/speaker-segmentation-models/sherpa-onnx-nemotron-3-diarization-int8-2026-12-21.tar.bz2`,
    sha256: "cbc655c4bead88b20d4b229b84db6084631a1699170d3c8c5ea38bfa3e5ccf53",
    only: ["*.onnx", "*/README.md"],
  },
];

/**
 * The program that runs the speaker model isn't in a numbered release yet, only in the
 * nightly one, which changes. So its checksum is GitHub's own, and subtitles do without it
 * if it can't be had. Once a release has it, it belongs into "runtime" above.
 */
const NIGHTLY = {
  folder: "turns",
  label: "the speaker program (40 MB, nightly build)",
  file: "sherpa-onnx-nightly-linux-x64-shared.tar.bz2",
  program: "sherpa-onnx-online-speaker-diarization",
};

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("This script installs Linux x64 builds. Elsewhere, set TRANSCRIPTION_PROVIDER to openai.");
}

const dir = path.resolve(process.env.TRANSCRIPTION_LOCAL_DIR || "bin/speech");
mkdirSync(dir, { recursive: true });

/** Which download a folder came from, and what was taken out of it. */
const MARK = ".installed";

function installed(target, mark) {
  try {
    return readFileSync(path.join(target, MARK), "utf8") === mark;
  } catch {
    return false;
  }
}

async function install({ folder, label, url, sha256, only, file, strip = 1 }) {
  const target = path.join(dir, folder);
  const mark = [sha256, ...(only ?? [file])].join("\n");
  if (installed(target, mark)) return;
  console.log(`Downloading ${label}`);
  const archive = path.join(dir, `${folder}.download`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
  const hash = createHash("sha256");
  await pipeline(createReadStream(archive), hash);
  if (hash.digest("hex") !== sha256) {
    rmSync(archive);
    throw new Error("The download is damaged or was changed. Try again.");
  }
  // Unpack beside the target and rename, so an interrupted install isn't mistaken for a whole one.
  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial);
  if (file) {
    renameSync(archive, path.join(partial, file));
  } else {
    const tar = spawnSync(
      "tar",
      ["-xjf", archive, "-C", partial, `--strip-components=${strip}`, "--wildcards", ...only],
      { stdio: "inherit" },
    );
    if (tar.status !== 0) throw new Error("Unpacking failed. It needs `tar` and `bzip2`.");
    rmSync(archive);
  }
  writeFileSync(path.join(partial, MARK), mark);
  rmSync(target, { recursive: true, force: true }); // an older one, only now that this one is whole
  renameSync(partial, target);
}

/** Any nightly build will do, so one that is there and starts is left alone. */
async function installNightly() {
  const { folder, label, file, program } = NIGHTLY;
  const starts = () => {
    const env = { ...process.env, LD_LIBRARY_PATH: path.join(dir, "runtime/lib") };
    const test = spawnSync(path.join(dir, folder, program), ["--help"], { encoding: "utf8", env });
    return !test.error && /--chunk-size-ms/.test(test.stdout + test.stderr);
  };
  if (starts()) return;
  try {
    const res = await fetch("https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/nightly");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const asset = (await res.json()).assets.find((a) => a.name === file);
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
    if (!sha256) throw new Error("the nightly build has no checksum");
    const url = `${RELEASES}/nightly/${file}`;
    await install({ folder, label, url, sha256, only: [`*/bin/${program}`], strip: 2 });
    if (!starts()) throw new Error("it doesn't start");
  } catch (e) {
    rmSync(path.join(dir, folder), { recursive: true, force: true });
    console.warn(`\nSpeakers won't be told apart (${e.message}). Everything else works. Run this again to retry.`);
  }
}

await Promise.all(PARTS.map(install));
await installNightly(); // needs the runtime's libraries to start

const check = spawnSync(path.join(dir, "runtime/bin/sherpa-onnx-offline"), ["--help"], { encoding: "utf8" });
if (check.error || !/--encoder/.test(check.stdout + check.stderr)) {
  throw new Error(`The recognizer doesn't start: ${check.error?.message ?? check.stderr}`);
}
console.log('\nReady. Set TRANSCRIPTION_PROVIDER="local" in .env and restart the app.');
