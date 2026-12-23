import { randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { errors } from "@/lib/errors";
import { resolveWithin } from "@/utils/fs";
import type { StorageProvider } from "./types";

/**
 * Keys use forward slashes on every platform, so one stored in the database also
 * works in a media URL. Accept backslashes, which Windows paths may bring in.
 */
export function normalizeKey(key: string): string {
  return key.replace(/\\/g, "/");
}

/**
 * Local filesystem storage rooted at a single directory. Every key is resolved
 * through `resolveWithin`, so a key that escapes the root (e.g. `../../.env`)
 * is rejected as a client error rather than touching the filesystem.
 */
export class LocalStorageProvider implements StorageProvider {
  readonly name = "local";

  constructor(private readonly root: string) {}

  private resolve(key: string): string {
    try {
      return resolveWithin(this.root, normalizeKey(key));
    } catch {
      throw errors.validation("Invalid media path.");
    }
  }

  async save(bytes: Uint8Array, key: string): Promise<string> {
    return this.replace(key, (tmp) => fs.writeFile(tmp, bytes));
  }

  async saveFile(localPath: string, key: string): Promise<string> {
    return this.replace(key, async (tmp) => {
      // A hard link is instant, but only works within one filesystem.
      await fs.link(localPath, tmp).catch(() => fs.copyFile(localPath, tmp));
    });
  }

  /**
   * Write beside the target, then rename over it. Readers see the old file or
   * the new one, never half of one, e.g. while a clip plays as it re-renders.
   */
  private async replace(key: string, write: (tmp: string) => Promise<void>): Promise<string> {
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await write(tmp);
      await fs.rename(tmp, target);
      return normalizeKey(key);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  async size(key: string): Promise<number | null> {
    const stat = await fs.stat(this.resolve(key)).catch(() => null);
    return stat?.isFile() ? stat.size : null;
  }

  stream(key: string, { start, end }: { start: number; end: number }): Readable {
    return createReadStream(this.resolve(key), { start, end });
  }

  async get(key: string): Promise<Buffer> {
    const target = this.resolve(key);
    try {
      return await fs.readFile(target);
    } catch {
      throw errors.fileNotFound();
    }
  }

  async exists(key: string): Promise<boolean> {
    const target = this.resolve(key);
    try {
      return (await fs.stat(target)).isFile();
    } catch {
      return false;
    }
  }

  async localPath(key: string): Promise<string | null> {
    return (await this.exists(key)) ? this.resolve(key) : null;
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}
