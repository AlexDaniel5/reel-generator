import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";

/*
 * What was found out about a video at some cost, kept in a small file beside it. So
 * whatever removes the video's folder removes the notes too, and notes about a video
 * that was since replaced are recognized as such.
 */

/** Kinds of notes: words that were heard, the same when listening again, and text that was seen. */
export type NoteKind = "speech" | "again" | "screen";

export const notesPath = (videoPath: string, kind: NoteKind) => `${videoPath}.${kind}.json`;

/** `by`: what made the notes, version included. Notes made by anything else are stale. */
export async function readNotes<T>(videoPath: string, kind: NoteKind, by: string): Promise<T | null> {
  try {
    const key = await keyOf(videoPath, by);
    const file = JSON.parse(await fs.readFile(notesPath(videoPath, kind), "utf8")) as { key: string; notes: T };
    return file.key === key && file.notes ? file.notes : null;
  } catch {
    return null; // not there yet, or unreadable: find out again
  }
}

export async function writeNotes<T>(videoPath: string, kind: NoteKind, by: string, notes: T): Promise<void> {
  const file = { key: await keyOf(videoPath, by), notes };
  // Rename into place, so a reader never sees half a file.
  const tmp = `${notesPath(videoPath, kind)}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(file));
  await fs.rename(tmp, notesPath(videoPath, kind));
}

async function keyOf(videoPath: string, by: string): Promise<string> {
  const { size, mtimeMs } = await fs.stat(videoPath);
  return `${by} ${size} ${Math.round(mtimeMs)}`;
}
