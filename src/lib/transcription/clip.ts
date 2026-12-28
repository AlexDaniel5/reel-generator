import { createLimiter } from "@/lib/jobs/limiter";
import { logger } from "@/lib/logger";
import type { Transcript, TranscriptWord } from "@/types";
import { recallAgain, recallSpeech, rememberAgain, rememberSpeech } from "./cache";
import { respellNames } from "./names";
import { hasSpeech } from "./resolve";
import { withSpeakers } from "./speakers";
import type { TimeRange, TranscriptionProvider } from "./types";
import { correctedByUploaded } from "./uploaded";
import { groupWords } from "./vtt";

/** Heard on both sides of the clip, so words at its edges are recognized whole. */
const CONTEXT_SEC = 2;
/** Less than that will do when the words are already known: the edges may move so far. */
const ENOUGH_CONTEXT_SEC = 1;

/** One at a time: a second request for the same words then finds them remembered. */
const inTurn = createLimiter(1);
const againInTurn = createLimiter(1);

const wordsOf = (t: Transcript) => t.segments.flatMap((s) => s.words ?? []);

/** What was heard, with the help of what people wrote about the same video. */
function corrected(heard: Transcript, stored: Transcript | null, about: string): Transcript {
  let words = wordsOf(heard);
  if (stored?.source === "uploaded" && words.length > 0) {
    const range = { start: words[0]!.start, end: words[words.length - 1]!.end };
    words = correctedByUploaded(words, wordsOf(stored), range, heard.voice);
  }
  words = withSpeakers(respellNames(words, about), heard.turns);
  const segments = groupWords(words);
  return { ...heard, text: segments.map((s) => s.text).join(" "), segments };
}

const widened = (clip: TimeRange, sec: number, durationSec: number): TimeRange => ({
  start: Math.max(0, clip.start - sec),
  end: durationSec > 0 ? Math.min(durationSec, clip.end + sec) : clip.end,
});

/**
 * The words for a clip's subtitles, transcribed from the very stretch of sound
 * the clip contains. Doing this per clip, when it renders, means the timing can't
 * go stale however the clip was cut or edited, every kind of video gets
 * subtitles, and only the seconds that are used get transcribed. What was heard is
 * remembered, so another style, title or a tighter cut needs no listening at all.
 *
 * `stored` is what the analysis read, often the video's own captions. Those may
 * be reworded and only roughly timed, so they are the fallback; but captions that
 * somebody made for the video, and its `title`, also help to get words right that
 * can't be told by listening. That is done anew each time, not remembered.
 */
export async function transcribeClip(
  sourcePath: string,
  clip: TimeRange,
  durationSec: number,
  stored: Transcript | null,
  transcriber: TranscriptionProvider,
  title = "",
): Promise<Transcript | null> {
  if (!transcriber.canTranscribeSpeech) {
    if (!stored) logger.warn("no subtitles: speech-to-text is not set up (TRANSCRIPTION_PROVIDER)");
    return stored;
  }
  const around = (sec: number) => widened(clip, sec, durationSec);
  try {
    const heard = await inTurn(async () => {
      const known = await recallSpeech(sourcePath, transcriber.name, around(ENOUGH_CONTEXT_SEC));
      if (known) return known;
      const range = around(CONTEXT_SEC);
      const transcript = await transcriber.transcribe(sourcePath, range);
      await rememberSpeech(sourcePath, transcriber.name, range, transcript).catch((e) =>
        logger.warn("could not save the transcribed words", { cause: e }),
      );
      return transcript;
    });
    return hasSpeech(heard) ? corrected(heard, stored, `${title}\n${stored?.about ?? ""}`) : stored;
  } catch (e) {
    // Without a fallback, fail: a reel that silently lost its subtitles looks done.
    if (!stored) throw e;
    logger.warn("transcribing the clip failed; using the stored transcript", { cause: e });
    return stored;
  }
}

/** What a second, different listening makes of a clip, or null if there is none. Remembered too. */
export async function hearClipAgain(
  sourcePath: string,
  clip: TimeRange,
  durationSec: number,
  transcriber: TranscriptionProvider,
): Promise<TranscriptWord[] | null> {
  try {
    return await againInTurn(async () => {
      const known = await recallAgain(sourcePath, transcriber.name, clip);
      if (known) return known;
      const range = widened(clip, CONTEXT_SEC, durationSec);
      const words = (await transcriber.hearAgain?.(sourcePath, range)) ?? null;
      if (words) await rememberAgain(sourcePath, transcriber.name, range, words);
      return words;
    });
  } catch (e) {
    logger.warn("could not listen to the clip again", { cause: e });
    return null;
  }
}
