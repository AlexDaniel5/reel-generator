import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { probeVideo } from "@/lib/video/metadata";
import { errors } from "@/lib/errors";
import type { Transcript, TranscriptSegment, TranscriptWord } from "@/types";
import { cutAudio, extractAudio, hasAudio, planChunks } from "./audio";
import type { TimeRange, TranscriptionProvider } from "./types";

interface WhisperWord {
  word: string;
  start: number;
  end: number;
}
interface WhisperSegment {
  text: string;
  start: number;
  end: number;
}
interface WhisperVerbose {
  text: string;
  language?: string;
  duration?: number;
  words?: WhisperWord[];
  segments?: WhisperSegment[];
}

/** Mono 16 kHz speech needs no more than this, and Whisper resamples to it anyway. */
const ENCODING = ["-b:a", "48k"];
/**
 * Longest piece sent in one request. The API rejects uploads over 25 MB; 20
 * minutes is about 7 MB, and keeps each request short enough to time out and
 * retry on its own.
 */
const CHUNK_SEC = 20 * 60;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const ATTEMPTS = 3;

/**
 * Whisper lists words without punctuation, which appears only in the full text.
 * Put it back, so captions can break where sentences do. Words that can't be
 * matched are kept as they are.
 */
export function restorePunctuation(words: TranscriptWord[], text: string): TranscriptWord[] {
  const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const written = text.split(/\s+/).filter(bare);
  let next = 0;
  return words.map((w) => {
    // Look a little ahead, so one mismatch doesn't lose the rest.
    const at = written.slice(next, next + 5).findIndex((t) => bare(t) === bare(w.text));
    if (at < 0) return w;
    next += at + 1;
    return { ...w, text: written[next - 1]! };
  });
}

/**
 * OpenAI (Whisper-compatible) transcription. Extracts audio with ffmpeg and
 * uploads it to the configured endpoint requesting word- and segment-level
 * timestamps. Long audio is sent in pieces and stitched back together.
 */
export class OpenAiTranscriptionProvider implements TranscriptionProvider {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly chunkSec = CHUNK_SEC,
  ) {}

  /** With the model, so that words heard by another one aren't reused (see cache.ts). */
  get name(): string {
    return `openai ${this.model}`;
  }

  get canTranscribeSpeech(): boolean {
    return this.apiKey.length > 0;
  }

  async transcribe(videoPath: string, range?: TimeRange): Promise<Transcript> {
    if (!this.apiKey) {
      throw errors.transcription("TRANSCRIPTION_API_KEY is not configured.");
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-audio-"));
    const audioPath = path.join(tmpDir, "audio.mp3");

    try {
      const { durationSec } = await probeVideo(videoPath);
      if (!(await hasAudio(videoPath))) return { text: "", durationSec, segments: [] };
      const { start: from, end: to } = range ?? { start: 0, end: durationSec };
      const silences = await extractAudio(videoPath, { start: from, end: to }, audioPath, ENCODING);
      const chunks = planChunks(to - from, silences, this.chunkSec);

      const merged: Required<Pick<WhisperVerbose, "text" | "words" | "segments">> &
        Pick<WhisperVerbose, "language" | "duration"> = {
        text: "", words: [], segments: [], duration: durationSec,
      };
      for (const [i, { start, end }] of chunks.entries()) {
        let file = audioPath;
        if (chunks.length > 1) {
          file = path.join(tmpDir, `part-${i}.mp3`);
          await cutAudio(audioPath, { start, end }, file, ENCODING);
        }
        const part = await this.request(await fs.readFile(file));
        const shift = <T extends { start: number; end: number }>(x: T): T => ({
          ...x,
          start: +(x.start + from + start).toFixed(3),
          end: +(x.end + from + start).toFixed(3),
        });
        merged.text = `${merged.text} ${part.text.trim()}`.trim();
        merged.language ??= part.language;
        merged.words.push(...(part.words ?? []).map(shift));
        merged.segments.push(...(part.segments ?? []).map(shift));
      }
      return this.toTranscript(merged, videoPath, { start: from, end: to });
    } catch (e) {
      if (e instanceof Error && e.name === "AppError") throw e;
      throw errors.transcription("Transcription request failed.", e);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Send one piece of audio, retrying when the service is busy or drops out. */
  private async request(bytes: Buffer): Promise<WhisperVerbose> {
    for (let attempt = 1; ; attempt++) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)], { type: "audio/mpeg" }), "audio.mp3");
      form.append("model", this.model);
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "word");
      form.append("timestamp_granularities[]", "segment");

      let problem: unknown;
      let status = 0;
      try {
        const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.ok) return (await res.json()) as WhisperVerbose;
        status = res.status;
        problem = (await res.text().catch(() => "")).slice(0, 500);
      } catch (e) {
        problem = e; // connection failure or timeout
      }

      const temporary = status === 0 || status === 429 || status >= 500;
      if (!temporary || attempt >= ATTEMPTS) {
        throw errors.transcription(
          status === 401
            ? "The transcription service rejected the API key. Check TRANSCRIPTION_API_KEY in .env."
            : status > 0
              ? `Transcription API returned ${status}.`
              : "The transcription service could not be reached.",
          problem,
        );
      }
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }

  private async toTranscript(
    data: WhisperVerbose,
    videoPath: string,
    range: TimeRange,
  ): Promise<Transcript> {
    let durationSec = data.duration ?? 0;
    if (!durationSec) {
      durationSec = (await probeVideo(videoPath).catch(() => null))?.durationSec ?? 0;
    }

    const words = restorePunctuation(
      (data.words ?? []).map((w) => ({ text: w.word.trim(), start: w.start, end: w.end })),
      data.text,
    );

    let segments: TranscriptSegment[];
    if (data.segments && data.segments.length > 0) {
      segments = data.segments.map((s) => ({ text: s.text.trim(), start: s.start, end: s.end, words: [] }));
      // Each word goes to exactly one segment: the last that has begun by the
      // word's middle. Matching by overlap would repeat words on a boundary.
      for (const w of words) {
        const middle = (w.start + w.end) / 2;
        (segments.filter((s) => s.start <= middle).at(-1) ?? segments[0]!).words!.push(w);
      }
    } else if (words.length > 0) {
      // Synthesize one segment if only words were returned.
      segments = [
        {
          text: data.text,
          start: words[0]!.start,
          end: words[words.length - 1]!.end,
          words,
        },
      ];
    } else {
      segments = [{ text: data.text, ...range, words: [] }];
    }

    return { text: data.text, language: data.language, durationSec, segments };
  }
}
