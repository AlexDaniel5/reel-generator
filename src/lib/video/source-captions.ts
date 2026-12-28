import type { TranscriptWord } from "@/types";
import { likeness } from "@/lib/transcription/sound-alike";
import type { ScreenLine, ScreenSample } from "./screen-text";

/*
 * Captions that are part of the picture itself. What sets them apart from signs,
 * titles and logos is that they say what is being said, at that moment, and keep
 * changing. So the text on screen is compared with the words that were heard.
 */

/** A caption may be up this long before or after its words are spoken. */
const AROUND_SEC = 4;
/** The share of a line's letters that has to be in words spoken around then. */
const MIN_SPOKEN = 0.6;
/** Text that stays longer than this isn't a caption, even if somebody reads it out. */
const MAX_SHOWN_SEC = 8;
/** One match is a coincidence. */
const MIN_SAMPLES = 2;
/** And so are matches in fewer than this share of the moments in which somebody speaks. */
const MIN_SHARE = 0.25;

/** Captions seen in the picture. Boxes are fractions of the picture's size. */
export interface SourceCaptions {
  /** Each moment at which there is one, and where. */
  seen: { at: number; box: Box; text: string }[];
  /** The height of a line of text. */
  lineHeight: number;
  /** The share of the moments with speech that have a caption. */
  coverage: number;
  /** The share of the captions' letters that was really said. */
  accuracy: number;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const wordsOf = (line: string) => line.split(/[\s-]+/).map(plain).filter(Boolean);
export const heightOf = (b: Box) => b.y1 - b.y0;
const middleOf = (b: Box) => (b.y0 + b.y1) / 2;
export const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
export const union = (boxes: Box[]): Box => ({
  x0: Math.min(...boxes.map((b) => b.x0)),
  y0: Math.min(...boxes.map((b) => b.y0)),
  x1: Math.max(...boxes.map((b) => b.x1)),
  y1: Math.max(...boxes.map((b) => b.y1)),
});

/** How many of a line's letters are in words that are spoken, and whether that means anything. */
function spokenShare(line: string, spoken: string[]): { share: number; telling: boolean } {
  const words = wordsOf(line);
  // Reading a word off a picture gets a letter wrong now and then.
  const said = words.filter((w) => spoken.some((s) => s === w || (w.length >= 4 && likeness(s, w) >= 0.75)));
  const letters = (list: string[]) => list.reduce((sum, w) => sum + w.length, 0);
  return {
    share: letters(said) / Math.max(1, letters(words)),
    // "the" is said all the time. Two words, or one long one, are something else.
    telling: letters(said) >= 5,
  };
}

const spokenAround = (at: number, words: TranscriptWord[]) =>
  words.filter((w) => w.end > at - AROUND_SEC && w.start < at + AROUND_SEC).map((w) => plain(w.text));

const isSpoken = (line: ScreenLine, spoken: string[]) => {
  const { share, telling } = spokenShare(line.text, spoken);
  return telling && share >= MIN_SPOKEN;
};

/** Whether there may be captions, going by a few moments: does any text say what is being said? */
export const mayHaveCaptions = (samples: ScreenSample[], words: TranscriptWord[]) =>
  samples.some(({ at, lines }) => {
    const spoken = spokenAround(at, words);
    return lines.some((line) => isSpoken(line, spoken));
  });

/** Find the captions among all text seen, or null if there are none. */
export function findSourceCaptions(
  samples: ScreenSample[],
  words: TranscriptWord[],
  step: number,
): SourceCaptions | null {
  /** How long the same text has been in the same place. */
  const shownFor = (line: ScreenLine) =>
    step *
    samples.filter((s) =>
      s.lines.some(
        (l) =>
          Math.abs(middleOf(l) - middleOf(line)) < heightOf(line) &&
          likeness(l.text, line.text) >= 0.8,
      ),
    ).length;

  const matches = samples.flatMap(({ at, lines }) => {
    const spoken = spokenAround(at, words);
    return lines
      .filter((line) => isSpoken(line, spoken) && shownFor(line) <= MAX_SHOWN_SEC)
      .map((line) => ({ at, line }));
  });
  if (matches.length === 0) return null;

  // Captions keep their place and size. Whatever else was read out doesn't share it.
  const home = median(matches.map((m) => middleOf(m.line)));
  const lineHeight = median(matches.map((m) => heightOf(m.line)));
  const [left, right] = [median(matches.map((m) => m.line.x0)), median(matches.map((m) => m.line.x1))];
  const belongs = (line: ScreenLine) =>
    line.x1 > left &&
    line.x0 < right &&
    Math.abs(middleOf(line) - home) <= 2.5 * lineHeight &&
    heightOf(line) <= 2.2 * lineHeight &&
    heightOf(line) >= 0.4 * lineHeight;

  const speaking = samples.filter(({ at }) => words.some((w) => w.start < at + 0.35 && w.end > at - 0.35));
  const confirmed = new Set(matches.filter((m) => belongs(m.line)).map((m) => m.at));
  const texts = new Set(matches.filter((m) => belongs(m.line)).map((m) => plain(m.line.text)));
  if (confirmed.size < Math.max(MIN_SAMPLES, MIN_SHARE * speaking.length) || texts.size < 2) return null;

  // Now that their place is known, a caption counts even if it couldn't be read well.
  const seen = samples.flatMap(({ at, lines }) => {
    const own = lines.filter(
      (l) => belongs(l) && shownFor(l) <= MAX_SHOWN_SEC && plain(l.text).length >= 2,
    );
    if (own.length === 0) return [];
    return [{ at, box: union(own), text: own.map((l) => l.text).join(" ") }];
  });
  const seenAt = new Set(seen.map((s) => s.at));
  const shares = seen.map((s) => spokenShare(s.text, spokenAround(s.at, words)).share);
  return {
    seen,
    lineHeight,
    coverage: speaking.filter((s) => seenAt.has(s.at)).length / Math.max(1, speaking.length),
    accuracy: shares.reduce((a, b) => a + b, 0) / Math.max(1, shares.length),
  };
}

/** Where the picture ends up in the 1080x1920 frame, in pixels. It may stick out. */
export interface Placement {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Text smaller than this can't be read on a phone: 11 points, the least that Apple
 * and Google recommend, on a screen on which the frame is 390 points wide.
 */
const MIN_LINE_PX = 30;
/** Captions that miss more of the speech than this don't replace ours... */
const MIN_COVERAGE = 0.7;
/** ...and neither do ones that say something else. */
const MIN_ACCURACY = 0.75;
/** A few letters at the edge may be misplaced by the reading. */
const EDGE_PX = 6;

export type Verdict =
  | { keep: true }
  | { keep: false; because: "too small" | "cut off" | "behind the app" | "incomplete" | "inaccurate" };

/**
 * Whether a viewer of the finished reel can do with the captions already in the
 * picture. `free` is the part of the frame that apps don't cover.
 */
export function judge(captions: SourceCaptions, placed: Placement, free: { top: number; bottom: number }): Verdict {
  const no = (because: Exclude<Verdict, { keep: true }>["because"]) => ({ keep: false as const, because });
  if (captions.lineHeight * placed.height < MIN_LINE_PX) return no("too small");
  const share = (test: (box: Box) => boolean) =>
    captions.seen.filter((s) => test(s.box)).length / captions.seen.length;
  const cutOff = share(
    (b) => placed.x + b.x0 * placed.width < -EDGE_PX || placed.x + b.x1 * placed.width > 1080 + EDGE_PX,
  );
  if (cutOff > 0.1) return no("cut off");
  const covered = share(
    (b) => placed.y + b.y0 * placed.height < free.top || placed.y + b.y1 * placed.height > free.bottom,
  );
  if (covered > 0.3) return no("behind the app");
  if (captions.coverage < MIN_COVERAGE) return no("incomplete");
  if (captions.accuracy < MIN_ACCURACY) return no("inaccurate");
  return { keep: true };
}

/** Whether hiding the captions would hide too much of the picture with them. */
export const tooLargeToCover = (captions: SourceCaptions) =>
  median(captions.seen.map((s) => (s.box.x1 - s.box.x0) * heightOf(s.box))) > 0.25;
