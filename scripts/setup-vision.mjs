/**
 * Install the local vision model that watches GTA 6 footage: the Ollama runtime
 * and the model, both inside bin/ollama (gitignored; delete the folder to remove
 * everything). Needs an NVIDIA GPU with 24 GB and about 25 GB of disk.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

const VERSION = "v0.40.25";
const SHA256 = "48dae470e2cf4a5d42d36dcf8a9364facef4bd277bf2a7a5e7518a9991d4ef99";
const MODEL = process.env.VISION_MODEL || "qwen3.6:27b";

const dir = path.resolve("bin/ollama");
const exe = path.join(dir, "bin/ollama");
const env = { ...process.env, OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODELS: path.join(dir, "models") };

if (!existsSync(exe)) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("This script installs Linux x64 builds. Elsewhere, install Ollama from https://ollama.com and pull the model.");
  }
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, "ollama.tar.zst");
  console.log(`Downloading Ollama ${VERSION} (1.8 GB)`);
  const res = await fetch(`https://github.com/ollama/ollama/releases/download/${VERSION}/ollama-linux-amd64.tar.zst`);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
  const hash = createHash("sha256");
  await pipeline(createReadStream(archive), hash);
  if (hash.digest("hex") !== SHA256) {
    rmSync(archive);
    throw new Error("The download is damaged or was changed. Try again.");
  }
  const tar = spawn("tar", ["-xf", "-", "-C", dir], { stdio: ["pipe", "inherit", "inherit"] });
  const done = new Promise((ok, no) => tar.on("close", (code) => (code === 0 ? ok() : no(new Error(`tar exit ${code}`)))));
  await pipeline(createReadStream(archive), createZstdDecompress(), tar.stdin);
  await done;
  rmSync(archive);
}

const isUp = () => fetch("http://127.0.0.1:11434/api/version").then((r) => r.ok, () => false);
const server = (await isUp()) ? null : spawn(exe, ["serve"], { env, stdio: "ignore" });
for (let i = 0; i < 50 && !(await isUp()); i++) await new Promise((r) => setTimeout(r, 200));
const pull = spawnSync(exe, ["pull", MODEL], { env, stdio: "inherit" });
server?.kill();
if (pull.status !== 0) process.exit(pull.status ?? 1);
console.log("\nReady. Start it with `npm run vision` and leave it running next to the app.");
