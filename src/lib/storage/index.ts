import { promises as fs, createReadStream, type ReadStream } from "node:fs";
import path from "node:path";
import { config } from "@/lib/config";
import { resolveWithin } from "@/utils/fs";

/**
 * Storage abstraction. Keys are always POSIX-style relative paths
 * ("projects/<id>/clips/<clip>.mp4") regardless of host OS, so a key stored in
 * the DB can be dropped straight into a `/api/media/<key>` URL. The local
 * provider maps keys onto a directory; an S3 provider would implement the same
 * interface.
 */
export interface StorageProvider {
  readonly name: string;
  save(data: Buffer | Uint8Array, key: string): Promise<string>;
  /** Move (or copy, across devices) an existing local file into storage. */
  saveFile(localFile: string, key: string): Promise<string>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  size(key: string): Promise<number>;
  /** Stream a byte range [start, end] (inclusive) of a stored object. */
  stream(key: string, range?: { start: number; end: number }): ReadStream;
  delete(key: string): Promise<void>;
  /** Absolute local path for the key, or null if it doesn't exist. */
  localPath(key: string): Promise<string | null>;
}

/** Normalise any key (possibly containing backslashes) to POSIX form. */
export function normalizeKey(key: string): string {
  return key.replace(/\\/g, "/").replace(/^\/+/, "");
}

class LocalStorageProvider implements StorageProvider {
  readonly name = "local";
  constructor(private readonly root: string) {}

  private abs(key: string): string {
    return resolveWithin(this.root, normalizeKey(key));
  }

  async save(data: Buffer | Uint8Array, key: string): Promise<string> {
    const k = normalizeKey(key);
    const p = this.abs(k);
    await fs.mkdir(path.dirname(p), { recursive: true });
    // Write to a temp name then rename so readers never see a partial file.
    const tmp = `${p}.${process.pid}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, p);
    return k;
  }

  async saveFile(localFile: string, key: string): Promise<string> {
    const k = normalizeKey(key);
    const p = this.abs(k);
    await fs.mkdir(path.dirname(p), { recursive: true });
    try {
      await fs.rename(localFile, p);
    } catch (e) {
      // EXDEV (different volume) or a locked file on Windows: copy instead.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EXDEV" && code !== "EPERM" && code !== "EBUSY") throw e;
      const tmp = `${p}.${process.pid}.tmp`;
      await fs.copyFile(localFile, tmp);
      await fs.rename(tmp, p);
      await fs.rm(localFile, { force: true }).catch(() => {});
    }
    return k;
  }

  async get(key: string): Promise<Buffer> {
    return fs.readFile(this.abs(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      const st = await fs.stat(this.abs(key));
      return st.isFile();
    } catch {
      return false;
    }
  }

  async size(key: string): Promise<number> {
    return (await fs.stat(this.abs(key))).size;
  }

  stream(key: string, range?: { start: number; end: number }): ReadStream {
    return createReadStream(this.abs(key), range ? { start: range.start, end: range.end } : {});
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.abs(key), { force: true });
  }

  async localPath(key: string): Promise<string | null> {
    return (await this.exists(key)) ? this.abs(key) : null;
  }
}

let instance: StorageProvider | null = null;

export function getStorage(): StorageProvider {
  if (!instance) instance = new LocalStorageProvider(config.storage.path);
  return instance;
}
