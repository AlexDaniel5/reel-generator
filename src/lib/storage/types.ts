import type { Readable } from "node:stream";

/**
 * Abstraction over where generated media lives. Paths are always relative,
 * POSIX-style keys (e.g. `projects/<id>/source.mp4`); the provider decides how
 * they map to real storage. Local filesystem today, S3-compatible later.
 */
export interface StorageProvider {
  readonly name: string;
  /**
   * Write bytes at `key`, creating any intermediate "directories". Resolves to
   * the key in its stored form, ready for the database.
   */
  save(bytes: Uint8Array, key: string): Promise<string>;
  /**
   * Store a file already on local disk. The original stays where it is, so the
   * caller cleans it up, and the contents never pass through memory (a source
   * video can be gigabytes). Resolves to the key, like `save`.
   */
  saveFile(localPath: string, key: string): Promise<string>;
  /** Size in bytes, or null when there is no such object. */
  size(key: string): Promise<number | null>;
  /** Stream bytes `start`..`end`, both inclusive. */
  stream(key: string, range: { start: number; end: number }): Readable;
  /** Read the full object at `key`. */
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  /**
   * Absolute local path for `key` when the object exists on local disk (FFmpeg
   * needs a real file), or null when it doesn't.
   */
  localPath(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
}
