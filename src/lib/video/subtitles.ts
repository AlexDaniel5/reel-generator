import { logger } from "@/lib/logger";
import { transcribeClip } from "@/lib/transcription/clip";
import { withFixes } from "@/lib/transcription/fixes";
import { isFiller, tokenKind } from "@/lib/transcription/tokens";
import type { TimeRange, TranscriptionProvider } from "@/lib/transcription/types";
import { wordlessVoice } from "@/lib/transcription/voice";
import type { CaptionLook, CaptionStyle, Transcript, TranscriptWord, VideoMetadata, WordFix } from "@/types";
import { APP_UI, picturePlacement, TARGET_HEIGHT } from "./framing";
import { readScreen, type ScreenSample } from "./screen-text";
import { coverCaptions, type SeenCaptions } from "./cover";
import { noteOnEdges, settleEdges } from "./edges";
import { findSourceCaptions, judge, mayHaveCaptions, tooLargeToCover } from "./source-captions";

/** What a reel's subtitles are made from. */
export interface Subtitles {
  /** Where to cut, which is not quite where it was asked for if that is within a word. */
  clip: TimeRange;
  /** The words to show, or null for none. */
  transcript: Transcript | null;
  /** The same as it was heard, before anybody corrected it. */
  heard: Transcript | null;
  /** Captions that the picture already has and that have to go. */
  cover: SeenCaptions | null;
  /** What somebody looking at the reel should know about them. */
  note: string | null;
}

/** Look at the picture this often, and at most this many times. */
const LOOK_EVERY_SEC = 1;
const MAX_LOOKS = 40;

/**
 * Get everything about a clip's subtitles: what is said and when, and whether the
 * picture shows it already. There is only ever one set of captions to see. If the
 * video's own can be read in the reel they stay, and none are added; if not, they
 * are hidden and ours are shown instead.
 */
export async function prepareSubtitles(opts: {
  sourcePath: string;
  metadata: VideoMetadata;
  clip: TimeRange;
  /** The transcript the analysis made, if it did. */
  stored: Transcript | null;
  /** The video's title. */
  title?: string | null;
  style: CaptionStyle;
  look: CaptionLook;
  /** Words that somebody corrected. */
  fixes?: WordFix[];
  transcriber: TranscriptionProvider;
  /** Called once the words are known, which is a while before the picture is looked through. */
  onHeard?: () => void;
}): Promise<Subtitles> {
  const { sourcePath, metadata, clip: asked, stored, title, style, look, transcriber } = opts;
  // Without words there is nothing to show, nor to tell captions from other text by.
  if (style === "none" || (!stored && !transcriber.canTranscribeSpeech)) {
    return { clip: asked, transcript: null, heard: null, cover: null, note: null };
  }

  const step = LOOK_EVERY_SEC * Math.ceil((asked.end - asked.start) / (MAX_LOOKS * LOOK_EVERY_SEC));
  // Most videos have no captions. Half the looks tell, by the time the words are there.
  const [heard, glance] = await Promise.all([
    transcribeClip(sourcePath, asked, metadata.durationSec, stored, transcriber, title ?? "").then((t) => {
      if (t) opts.onHeard?.();
      return t;
    }),
    lookAt(sourcePath, asked, 2 * step),
  ]);
  const transcript = heard && withFixes(heard, opts.fixes ?? []);
  const around = (heard?.segments ?? []).flatMap((s) => s.words ?? []);
  // Other people's captions don't say to the split second when a word is spoken.
  const clip = heard?.source === "speech" ? settleEdges(around, asked, metadata.durationSec) : asked;
  const inClip = (list: TranscriptWord[]) =>
    list.filter((w) => w.end > clip.start && w.start < clip.end && tokenKind(w.text) === "speech");
  const words = inClip(around);
  const shown = inClip((transcript?.segments ?? []).flatMap((s) => s.words ?? []));
  const notes = [noteOnEdges(asked, clip), noteOnUnheard(shown, transcript, clip)];
  const note = (...more: (string | null)[]) => [...more, ...notes].filter(Boolean).join(" ") || null;

  // At the same moments as before, whatever became of the edges: those are remembered.
  const looked = { start: asked.start, end: clip.end };

  const captions = mayHaveCaptions(glance, words)
    ? findSourceCaptions(await lookAt(sourcePath, looked, step), words, step)
    : null;
  if (!captions) return { clip, transcript, heard, cover: null, note: note() };

  const free = { top: APP_UI.top, bottom: TARGET_HEIGHT - APP_UI.bottom };
  const verdict = judge(captions, picturePlacement(metadata, clip), free);
  const wish = look.existing ?? "auto";
  const keep = wish === "keep" || (wish === "auto" && (verdict.keep || tooLargeToCover(captions)));
  logger.info("the video has captions in the picture", { keep, wish, verdict: JSON.stringify(verdict) });
  if (keep) {
    return {
      clip,
      transcript: null,
      heard: null,
      cover: null,
      note: "This video already shows captions, so none were added.",
    };
  }

  const why = verdict.keep ? "" : WHY[verdict.because];
  return {
    clip,
    transcript,
    heard,
    cover: await coverCaptions(sourcePath, clip, looked, captions, words, step / 2),
    note: note(`The captions already in the picture${why} were replaced.`),
  };
}

const WHY = {
  "too small": ", too small to read on a phone,",
  "cut off": ", cut off at the sides,",
  "behind the app": ", hidden behind the app\u2019s own buttons,",
  incomplete: ", which leave out much of what is said,",
  inaccurate: ", which don\u2019t match what is said,",
};

/** Not being able to read the picture is no reason to have no reel. */
async function lookAt(sourcePath: string, clip: TimeRange, step: number): Promise<ScreenSample[]> {
  try {
    return await readScreen(sourcePath, clip, step);
  } catch (e) {
    logger.warn("could not check the picture for captions", { cause: e });
    return [];
  }
}

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

/** Say where speech is missing from the subtitles, rather than leave it to be found out. */
function noteOnUnheard(words: TranscriptWord[], transcript: Transcript | null, clip: TimeRange): string | null {
  if (!words.some((w) => !isFiller(w.text))) return null; // singing or shouting, most likely
  const gaps = wordlessVoice(words, transcript?.voice ?? [], clip);
  if (gaps.length === 0) return null;
  const at = gaps.map((g) => `${clock(g.start - clip.start)}-${clock(Math.ceil(g.end - clip.start))}`);
  // A voice isn't always words: it may as well be a laugh.
  return `There is a voice at ${at.join(" and ")}, but no words could be made out, so there are no subtitles then.`;
}
