import { promises as fs } from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";

/** Directories this app creates for downloads in progress. */
const DOWNLOAD_DIR = /^reel-src-/;
/** Far longer than any analysis takes, so a live one is never touched. */
const STALE_MS = 6 * 60 * 60_000;

/**
 * Remove downloads abandoned by a crash. A finished analysis cleans up after
 * itself, but a killed process can't, and each leftover may be gigabytes.
 */
export async function removeStaleDownloads(dir: string, now = Date.now()): Promise<number> {
  let removed = 0;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!DOWNLOAD_DIR.test(name)) continue;
    const full = path.join(dir, name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat?.isDirectory() || now - stat.mtimeMs < STALE_MS) continue;
    await fs.rm(full, { recursive: true, force: true }).catch(() => {});
    removed++;
  }
  if (removed > 0) logger.info("removed abandoned downloads", { dir, removed });
  return removed;
}
