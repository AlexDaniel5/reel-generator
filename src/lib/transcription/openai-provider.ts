import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { runFfmpeg } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import { errors } from "@/lib/errors";
import type { Transcript, TranscriptSegment, TranscriptWord } from "@/types";
import type { TranscriptionProvider } from "./types";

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
const AUDIO_KBPS = 48;
/**
 * Longest piece sent in one request. The API rejects uploads over 25 MB; 20
 * minutes is about 7 MB, and keeps each request short enough to time out and
 * retry on its own.
 */
const CHUNK_SEC = 20 * 60;
/** How far from the ideal cut to look for a silence, so no word is split. */
const CUT_SEARCH_SEC = 60;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const ATTEMPTS = 3;

/**
 * Where to divide audio into pieces of at most `maxSec`, cutting in the middle
 * of the last silence before each limit when there is one.
 */
export function planChunks(
  durationSec: number,
  silences: { start: number; end: number }[],
  maxSec = CHUNK_SEC,
): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  let start = 0;
  while (durationSec - start > maxSec) {
    const limit = start + maxSec;
    const earliest = limit - Math.min(CUT_SEARCH_SEC, maxSec / 2);
    const cuts = silences.map((s) => (s.start + s.end) / 2).filter((t) => t > earliest && t <= limit);
    const cut = cuts.length > 0 ? Math.max(...cuts) : limit;
    chunks.push({ start, end: cut });
    start = cut;
  }
  chunks.push({ start, end: durationSec });
  return chunks;
}

/** Read `silencedetect` results from ffmpeg's log. */
function parseSilences(log: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    if (m[1] === "start") start = Number(m[2]);
    else if (start !== null) {
      out.push({ start, end: Number(m[2]) });
      start = null;
    }
  }
  return out;
}

/**
 * OpenAI (Whisper-compatible) transcription. Extracts audio with ffmpeg and
 * uploads it to the configured endpoint requesting word- and segment-level
 * timestamps. Long audio is sent in pieces and stitched back together.
 */
export class OpenAiTranscriptionProvider implements TranscriptionProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly chunkSec = CHUNK_SEC,
  ) {}

  get canTranscribeSpeech(): boolean {
    return this.apiKey.length > 0;
  }

  async transcribe(videoPath: string): Promise<Transcript> {
    if (!this.apiKey) {
      throw errors.transcription("TRANSCRIPTION_API_KEY is not configured.");
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-audio-"));
    const audioPath = path.join(tmpDir, "audio.mp3");

    try {
      const { durationSec } = await probeVideo(videoPath);
      const { stderr } = await runFfmpeg([
        "-y", "-i", videoPath, "-vn", "-af", "silencedetect=noise=-35dB:d=0.4",
        "-ac", "1", "-ar", "16000", "-b:a", `${AUDIO_KBPS}k`, audioPath,
      ]);
      const chunks = planChunks(durationSec, parseSilences(stderr), this.chunkSec);

      const merged: Required<Pick<WhisperVerbose, "text" | "words" | "segments">> &
        Pick<WhisperVerbose, "language" | "duration"> = {
        text: "", words: [], segments: [], duration: durationSec,
      };
      for (const [i, { start, end }] of chunks.entries()) {
        let file = audioPath;
        if (chunks.length > 1) {
          file = path.join(tmpDir, `part-${i}.mp3`);
          await runFfmpeg([
            "-y", "-ss", start.toFixed(3), "-t", (end - start).toFixed(3), "-i", audioPath,
            "-b:a", `${AUDIO_KBPS}k`, file,
          ]);
        }
        const part = await this.request(await fs.readFile(file));
        const shift = <T extends { start: number; end: number }>(x: T): T => ({
          ...x,
          start: +(x.start + start).toFixed(3),
          end: +(x.end + start).toFixed(3),
        });
        merged.text = `${merged.text} ${part.text.trim()}`.trim();
        merged.language ??= part.language;
        merged.words.push(...(part.words ?? []).map(shift));
        merged.segments.push(...(part.segments ?? []).map(shift));
      }
      return this.toTranscript(merged, videoPath);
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

  private async toTranscript(data: WhisperVerbose, videoPath: string): Promise<Transcript> {
    let durationSec = data.duration ?? 0;
    if (!durationSec) {
      durationSec = (await probeVideo(videoPath).catch(() => null))?.durationSec ?? 0;
    }

    const words: TranscriptWord[] = (data.words ?? []).map((w) => ({
      text: w.word,
      start: w.start,
      end: w.end,
    }));

    let segments: TranscriptSegment[];
    if (data.segments && data.segments.length > 0) {
      segments = data.segments.map((s) => ({
        text: s.text.trim(),
        start: s.start,
        end: s.end,
        words: words.filter((w) => w.end > s.start && w.start < s.end),
      }));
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
      segments = [{ text: data.text, start: 0, end: durationSec, words: [] }];
    }

    return { text: data.text, language: data.language, durationSec, segments };
  }
}
