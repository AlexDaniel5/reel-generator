import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpeg from "ffmpeg-static";

/** Build the things every test file copies: an empty database and a test video. */
export default function setup({ provide }: { provide: (key: "fixtures", v: string) => void }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reel-int-"));
  execFileSync("npx", ["prisma", "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${path.join(dir, "template.db")}` },
    stdio: "pipe",
  });
  execFileSync(ffmpeg as unknown as string, [
    "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15:duration=60",
    "-f", "lavfi", "-i", "sine=frequency=320:duration=60",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    path.join(dir, "source.mp4"),
  ], { stdio: "pipe" });
  provide("fixtures", dir);
  return () => rmSync(dir, { recursive: true, force: true });
}

declare module "vitest" {
  export interface ProvidedContext {
    fixtures: string;
  }
}
