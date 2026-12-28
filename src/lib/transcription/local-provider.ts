import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { createLimiter } from "@/lib/jobs/limiter";
import { run } from "@/lib/video/ffmpeg";
import { probeVideo } from "@/lib/video/metadata";
import type { Transcript, TranscriptWord } from "@/types";
import { cutAudio, extractAudio, hasAudio, planChunks } from "./audio";
import { alignToSound, wavSamples } from "./timing";
import type { TimeRange, TranscriptionProvider, Turn } from "./types";
import { groupWords } from "./vtt";

/** The recognizer's memory grows with the length of what it hears at once. */
const CHUNK_SEC = 60;
/** Pieces per run. Each run loads the model (about 2s); each piece adds ~0.6 GB. */
const CHUNKS_PER_RUN = 2;
/** The longer the stretch it judges at once, the better it tells people apart. */
const HEARD_AT_ONCE_MS = 27200;
const THREADS = Math.min(4, os.availableParallelism());
/** One run at a time: each holds over a gigabyte and keeps its threads busy. */
const oneRun = createLimiter(1);

/** What the recognizer prints for each file. Times are seconds from its start. */
export interface RecognizedTokens {
  /** Pieces of words. One that begins with a space begins a new word. */
  tokens: string[];
  timestamps: number[];
  durations: number[];
  /** The logarithm of how likely each piece was. */
  ys_log_probs?: number[];
}

/** Join word pieces into words, on the clock of whatever `offset` is relative to. */
export function wordsFromTokens(r: RecognizedTokens, offset = 0): TranscriptWord[] {
  const words: (TranscriptWord & { logs: number[] })[] = [];
  r.tokens.forEach((token, i) => {
    const start = offset + r.timestamps[i]!;
    const end = start + (r.durations[i] ?? 0);
    let word = words[words.length - 1];
    if (!word || token.startsWith(" ")) words.push((word = { text: "", start, end, logs: [] }));
    word.text += token.trim();
    // Punctuation is written, not spoken, so it doesn't make the word longer.
    if (!/[\p{L}\p{N}]/u.test(token)) return;
    word.end = Math.max(word.end, end);
    const log = r.ys_log_probs?.[i];
    if (log !== undefined) word.logs.push(log);
  });
  return words
    .filter((w) => w.text)
    .map(({ logs, ...w }) => ({
      text: w.text,
      start: +w.start.toFixed(3),
      end: +w.end.toFixed(3),
      ...(logs.length > 0
        ? { confidence: +Math.exp(logs.reduce((sum, v) => sum + v, 0) / logs.length).toFixed(3) }
        : {}),
    }));
}

/** The shortest a word can be: one step of the recognizer's clock. */
const STEP = 0.08;

/** In very fast speech several words can get the same moment. Give each its own, in order. */
export function inOrder(words: TranscriptWord[]): TranscriptWord[] {
  const out = words.map((w) => ({ ...w }));
  for (let i = 1; i < out.length; i++) {
    out[i]!.start = Math.max(out[i]!.start, +(out[i - 1]!.start + STEP / 2).toFixed(3));
  }
  out.forEach((w, i) => {
    const next = out[i + 1]?.start ?? Infinity;
    w.end = +Math.min(Math.max(w.end, w.start + STEP), next).toFixed(3);
  });
  return out;
}

/**
 * Speech-to-text on this machine: free, private and quick enough on the CPU to
 * run for every reel. Uses the Parakeet Ultra model through sherpa-onnx, and a
 * small voice detector; `npm run setup:speech` puts them in one folder.
 */
export class LocalTranscriptionProvider implements TranscriptionProvider {
  readonly name: string;
  readonly canTranscribeSpeech = true;

  constructor(private readonly dir: string) {
    // Another model hears other words, so what an earlier one heard is then stale.
    let model = "";
    try {
      model = readFileSync(path.join(dir, "model/.installed"), "utf8").trim().slice(0, 12);
    } catch {
      // Put there by hand, or by an older installer.
    }
    // Nor does it know who spoke, if that couldn't be told at the time.
    const turns = this.canTellSpeakers() ? "with speakers" : "";
    this.name = ["local", model, turns].filter(Boolean).join(" ");
  }

  async transcribe(videoPath: string, range?: TimeRange): Promise<Transcript> {
    const binary = path.join(this.dir, "runtime/bin/sherpa-onnx-offline");
    if (!existsSync(binary)) {
      throw errors.transcription("Speech-to-text isn't installed. Run `npm run setup:speech` once.");
    }

    const { durationSec } = await probeVideo(videoPath);
    const { start, end } = range ?? { start: 0, end: durationSec };
    let words: TranscriptWord[] = [];
    let voiceAt: TimeRange[] | undefined;
    let turnsAt: Turn[] | undefined;

    if (await hasAudio(videoPath)) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-speech-"));
      try {
        const audio = path.join(tmpDir, "audio.wav");
        const silences = await extractAudio(videoPath, { start, end }, audio);
        // These are only of use for a reel's own seconds, so don't do them for a whole video.
        const listening = Promise.all([
          range && this.detectVoice(audio, path.join(tmpDir, "voice.wav")),
          range && this.detectTurns(audio),
        ]);
        const chunks = planChunks(end - start, silences, CHUNK_SEC);
        for (let i = 0; i < chunks.length; i += CHUNKS_PER_RUN) {
          const batch = chunks.slice(i, i + CHUNKS_PER_RUN);
          const files = await Promise.all(
            batch.map(async (chunk, k) => {
              if (chunks.length === 1) return audio;
              const file = path.join(tmpDir, `part-${i + k}.wav`);
              await cutAudio(audio, chunk, file);
              return file;
            }),
          );
          const results = await this.recognize(binary, files);
          results.forEach((r, k) => words.push(...wordsFromTokens(r, batch[k]!.start)));
        }
        const [voice, turns] = await listening;
        const onVideoClock = <T extends TimeRange>(t: T): T => ({
          ...t,
          start: +(t.start + start).toFixed(3),
          end: +(t.end + start).toFixed(3),
        });
        words = inOrder(alignToSound(words, wavSamples(await fs.readFile(audio)))).map(onVideoClock);
        voiceAt = voice?.map(onVideoClock);
        turnsAt = turns?.map(onVideoClock);
      } catch (e) {
        if (e instanceof Error && e.name === "AppError") throw e;
        throw errors.transcription("The speech could not be transcribed.", e);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const segments = groupWords(words);
    return {
      text: segments.map((s) => s.text).join(" "),
      language: "en",
      durationSec,
      segments,
      source: "speech",
      ...(voiceAt ? { voice: voiceAt } : {}),
      ...(turnsAt ? { turns: turnsAt } : {}),
    };
  }

  /** Listen again with the noise taken out of the sound, which also makes words harder to hear. */
  async hearAgain(videoPath: string, { start, end }: TimeRange): Promise<TranscriptWord[] | null> {
    const cleaner = path.join(this.dir, "runtime/bin/sherpa-onnx-offline-denoiser");
    const model = path.join(this.dir, "cleaner/gtcrn_simple.onnx");
    if (![cleaner, model].every(existsSync) || !(await hasAudio(videoPath))) return null;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reel-speech-"));
    try {
      const audio = path.join(tmpDir, "audio.wav");
      const clean = path.join(tmpDir, "clean.wav");
      const silences = await extractAudio(videoPath, { start, end }, audio);
      await run(cleaner, [`--speech-denoiser-gtcrn-model=${model}`, `--input-wav=${audio}`, `--output-wav=${clean}`]);
      const words: TranscriptWord[] = [];
      for (const [i, chunk] of planChunks(end - start, silences, CHUNK_SEC).entries()) {
        const file = path.join(tmpDir, `part-${i}.wav`);
        await cutAudio(clean, chunk, file);
        const [heard] = await this.recognize(path.join(this.dir, "runtime/bin/sherpa-onnx-offline"), [file]);
        words.push(...wordsFromTokens(heard!, start + chunk.start));
      }
      return inOrder(words);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private get turnsProgram() {
    return path.join(this.dir, "turns/sherpa-onnx-online-speaker-diarization");
  }
  private get turnsModel() {
    return path.join(this.dir, "speakers/nemotron-3-diarization.int8.onnx");
  }
  private canTellSpeakers() {
    return existsSync(this.turnsProgram) && existsSync(this.turnsModel);
  }

  /** Who speaks when, or undefined if that can't be told. */
  private async detectTurns(audio: string): Promise<Turn[] | undefined> {
    if (!this.canTellSpeakers()) return undefined;
    try {
      const { stdout, stderr } = await run(
        this.turnsProgram,
        [`--model=${this.turnsModel}`, `--num-threads=${THREADS}`, `--chunk-size-ms=${HEARD_AT_ONCE_MS}`, audio],
        { env: { ...process.env, LD_LIBRARY_PATH: path.join(this.dir, "runtime/lib") } },
      );
      return [...`${stdout}\n${stderr}`.matchAll(/^\s*([\d.]+) -- ([\d.]+) speaker_(\d+)\s*$/gm)].map((m) => ({
        start: Number(m[1]),
        end: Number(m[2]),
        speaker: Number(m[3]),
      }));
    } catch (e) {
      logger.warn("could not tell the speakers apart", { cause: e });
      return undefined;
    }
  }

  /** When somebody is speaking, or undefined if that can't be told. */
  private async detectVoice(audio: string, scratch: string): Promise<TimeRange[] | undefined> {
    const detector = path.join(this.dir, "runtime/bin/sherpa-onnx-vad");
    const model = path.join(this.dir, "vad/silero_vad.onnx");
    if (!existsSync(detector) || !existsSync(model)) return undefined;
    try {
      const { stdout, stderr } = await run(detector, [
        `--silero-vad-model=${model}`,
        "--silero-vad-min-silence-duration=0.2",
        "--silero-vad-min-speech-duration=0.2",
        audio,
        scratch,
      ]);
      return [...`${stdout}\n${stderr}`.matchAll(/^\s*([\d.]+) -- ([\d.]+)\s*$/gm)].map((m) => ({
        start: Number(m[1]),
        end: Number(m[2]),
      }));
    } catch (e) {
      logger.warn("could not tell where there is speech", { cause: e });
      return undefined;
    }
  }

  /** One result per file, in order. */
  private async recognize(binary: string, files: string[]): Promise<RecognizedTokens[]> {
    const model = (name: string) => path.join(this.dir, "model", name);
    const { stdout } = await oneRun(() => run(binary, [
      `--num-threads=${THREADS}`,
      "--model-type=nemo_transducer",
      `--encoder=${model("encoder.int8.onnx")}`,
      `--decoder=${model("decoder.int8.onnx")}`,
      `--joiner=${model("joiner.int8.onnx")}`,
      `--tokens=${model("tokens.txt")}`,
      ...files,
    ]));
    const results = stdout
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as RecognizedTokens);
    if (results.length !== files.length) {
      throw new Error(`expected ${files.length} transcripts, got ${results.length}`);
    }
    return results;
  }
}
