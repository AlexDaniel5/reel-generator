import type { Transcript, TranscriptWord } from "@/types";
import { readNotes, writeNotes, type NoteKind } from "@/lib/video/notes";
import type { TimeRange } from "./types";

/** Raise this when the same sound would now give different words or times. */
const VERSION = 3;
/** Stretches kept per video; the oldest go first. */
const MAX_KEPT = 40;

interface Heard extends TimeRange {
  transcript: Transcript;
}

interface HeardAgain extends TimeRange {
  words: TranscriptWord[];
}

const by = (engine: string) => `v${VERSION} ${engine}`;

/** Words already heard in a stretch that contains all of `range`, or null. */
export async function recallSpeech(videoPath: string, engine: string, range: TimeRange): Promise<Transcript | null> {
  return (await recall<Heard>("speech", videoPath, engine, range))?.transcript ?? null;
}

export function rememberSpeech(
  videoPath: string,
  engine: string,
  range: TimeRange,
  transcript: Transcript,
): Promise<void> {
  return remember<Heard>("speech", videoPath, engine, { ...range, transcript });
}

/** The same for what was heard the second time. */
export async function recallAgain(videoPath: string, engine: string, range: TimeRange): Promise<TranscriptWord[] | null> {
  return (await recall<HeardAgain>("again", videoPath, engine, range))?.words ?? null;
}

export function rememberAgain(
  videoPath: string,
  engine: string,
  range: TimeRange,
  words: TranscriptWord[],
): Promise<void> {
  return remember<HeardAgain>("again", videoPath, engine, { ...range, words });
}

async function recall<T extends TimeRange>(
  kind: NoteKind,
  videoPath: string,
  engine: string,
  range: TimeRange,
): Promise<T | undefined> {
  const heard = await readNotes<T[]>(videoPath, kind, by(engine));
  return heard?.find((h) => h.start <= range.start && h.end >= range.end);
}

async function remember<T extends TimeRange>(kind: NoteKind, videoPath: string, engine: string, note: T): Promise<void> {
  const heard = (await readNotes<T[]>(videoPath, kind, by(engine))) ?? [];
  // A longer stretch makes the shorter ones inside it unnecessary.
  const others = heard.filter((h) => h.start < note.start || h.end > note.end);
  await writeNotes(videoPath, kind, by(engine), [...others, note].slice(-MAX_KEPT));
}
