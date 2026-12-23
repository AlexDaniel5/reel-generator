import type { CaptionStyle, Transcript, TranscriptWord } from "@/types";
import { tokenKind, tokenize } from "@/lib/transcription/tokens";
import { FONT_FAMILY } from "./fonts";
import { APP_UI, TARGET_HEIGHT, TARGET_WIDTH, type TextRegion } from "./framing";
import { fitText, type FitBox, type FittedText } from "./text-layout";

/** A single on-screen caption with clip-relative timing. */
export interface CaptionCue {
  start: number; // seconds, relative to clip start
  end: number;
  text: string;
}

export interface CaptionOptions {
  maxWordsPerCue?: number;
  maxCueSeconds?: number;
  /** Whether a caption is short enough to show at full size (see captionFits). */
  fits?: (text: string) => boolean;
}

const DEFAULTS: Required<CaptionOptions> = {
  maxWordsPerCue: 5,
  maxCueSeconds: 3.5,
  fits: () => true,
};

const PHRASE_PAUSE = 0.8; // a silence (s) that always starts a new caption
const BRIDGE_GAP = 0.6; // shorter silences: hold the caption instead of blinking
const LINGER = 0.3; // how long a caption stays up when silence follows

/**
 * Words spoken inside [clipStart, clipEnd]. A word cut by the clip's edge
 * belongs to whichever side holds most of it, so a clip never opens with the
 * tail of the previous sentence on screen.
 */
function wordsInRange(
  transcript: Transcript,
  clipStart: number,
  clipEnd: number,
): TranscriptWord[] {
  return transcript.segments
    .flatMap(segmentWords)
    .filter((w) => {
      const middle = (w.start + w.end) / 2;
      return middle >= clipStart && middle < clipEnd && tokenKind(w.text) === "speech";
    })
    .sort((a, b) => a.start - b.start);
}

/** A segment's words, spreading its text evenly when it has no word timings. */
function segmentWords(seg: Transcript["segments"][number]): TranscriptWord[] {
  if (seg.words && seg.words.length > 0) return seg.words;
  const tokens = tokenize(seg.text);
  const per = Math.max(0.01, seg.end - seg.start) / Math.max(1, tokens.length);
  return tokens.map((text, i) => ({
    text,
    start: seg.start + i * per,
    end: seg.start + (i + 1) * per,
  }));
}

/** Split words where a speaker would: at pauses and punctuation. */
function phrases(words: TranscriptWord[]): TranscriptWord[][] {
  const out: TranscriptWord[][] = [];
  let cur: TranscriptWord[] = [];
  words.forEach((w, i) => {
    cur.push(w);
    const next = words[i + 1];
    const ends =
      !next ||
      next.start - w.end > PHRASE_PAUSE ||
      /[.!?\u2026]["')\]]*$/.test(w.text) ||
      (/[,;:]["')\]]*$/.test(w.text) && cur.length >= 3);
    if (ends) {
      out.push(cur);
      cur = [];
    }
  });
  return out;
}

/**
 * Cut a phrase into the fewest captions that satisfy the limits, evenly sized:
 * six words become 3 + 3, not 5 + 1.
 */
function splitPhrase(
  phrase: TranscriptWord[],
  opts: Required<CaptionOptions>,
): TranscriptWord[][] {
  const text = (ws: TranscriptWord[]) => ws.map((w) => w.text).join(" ");
  for (let n = Math.ceil(phrase.length / opts.maxWordsPerCue); n < phrase.length; n++) {
    const parts = Array.from({ length: n }, (_, i) =>
      phrase.slice(
        Math.round((i * phrase.length) / n),
        Math.round(((i + 1) * phrase.length) / n),
      ),
    );
    const ok = parts.every(
      (p) =>
        p.length <= opts.maxWordsPerCue &&
        p[p.length - 1]!.end - p[0]!.start <= opts.maxCueSeconds &&
        opts.fits(text(p)),
    );
    if (ok) return parts;
  }
  return phrase.map((w) => [w]);
}

/**
 * Build timed captions for a clip. Captions never overlap (they share one spot
 * on screen), and each appears exactly when its first word is spoken.
 */
export function buildCaptionCues(
  transcript: Transcript,
  clipStart: number,
  clipEnd: number,
  options: CaptionOptions = {},
): CaptionCue[] {
  const opts = { ...DEFAULTS, ...options };
  const groups = phrases(wordsInRange(transcript, clipStart, clipEnd)).flatMap((p) =>
    splitPhrase(p, opts),
  );
  const length = clipEnd - clipStart;
  return groups
    .map((words, i) => {
      const spokenEnd = words[words.length - 1]!.end;
      const nextStart = groups[i + 1]?.[0]?.start ?? Infinity;
      const end = nextStart - spokenEnd < BRIDGE_GAP ? nextStart : spokenEnd + LINGER;
      return {
        text: words.map((w) => w.text).join(" "),
        start: Math.max(0, words[0]!.start - clipStart),
        end: Math.min(length, end - clipStart),
      };
    })
    .filter((c) => c.end > c.start && c.text.trim().length > 0);
}

// --- ASS subtitle generation -------------------------------------------------

interface StylePreset {
  fontSize: number;
  primary: string; // &HAABBGGRR
  outline: string;
  back: string;
  bold: 0 | -1;
  borderStyle: 1 | 3; // 1 = outline+shadow, 3 = opaque box
  outlineWidth: number;
  shadow: number;
  marginV: number;
  uppercase: boolean;
}

// ASS colours are &HAABBGGRR (alpha 00 = opaque).
// Presets for the CROP layout: light text with an outline, drawn over the video.
const STYLE_PRESETS: Record<CaptionStyle, StylePreset> = {
  classic: {
    fontSize: 78,
    primary: "&H00FFFFFF",
    outline: "&H00000000",
    back: "&H00000000",
    bold: -1,
    borderStyle: 1,
    outlineWidth: 5,
    shadow: 2,
    marginV: 380,
    uppercase: false,
  },
  bold: {
    fontSize: 96,
    primary: "&H0000F2FF", // bright yellow
    outline: "&H00000000",
    back: "&H00000000",
    bold: -1,
    borderStyle: 1,
    outlineWidth: 8,
    shadow: 3,
    marginV: 420,
    uppercase: true,
  },
  minimal: {
    fontSize: 66,
    primary: "&H00FFFFFF",
    outline: "&H00000000",
    back: "&H00000000",
    bold: 0,
    borderStyle: 1,
    outlineWidth: 2,
    shadow: 0,
    marginV: 300,
    uppercase: false,
  },
  highlight: {
    fontSize: 80,
    primary: "&H00FFFFFF",
    outline: "&H00000000",
    back: "&H00202020", // opaque dark box behind text
    bold: -1,
    borderStyle: 3,
    outlineWidth: 6,
    shadow: 0,
    marginV: 380,
    uppercase: false,
  },
};

/** Seconds as h:mm:ss.cc. */
function assTime(seconds: number): string {
  // Subtitles only count in 10 ms steps. Rounding up could miss the frame the
  // word starts on and show the caption one frame late, so round down.
  const cs = Math.max(0, Math.floor(seconds * 100 + 1e-6));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(cs / 360000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
}

/** Make text literal: no override blocks, and no "\\N"-style escapes. */
function escapeAssText(text: string): string {
  return text.replace(/[{}]/g, "").replace(/\\/g, "\\\u2060").replace(/\s+/g, " ").trim();
}

// Presets for the FIT layout: dark text drawn on the solid bands above/below
// the video. Positioned per-event with \pos, so marginV is unused here.
const FIT_STYLE_PRESETS: Record<CaptionStyle, StylePreset> = {
  classic: {
    fontSize: 74,
    primary: "&H00222222", // near-black
    outline: "&H00FFFFFF",
    back: "&H00000000",
    bold: -1,
    borderStyle: 1,
    outlineWidth: 0,
    shadow: 0,
    marginV: 0,
    uppercase: false,
  },
  bold: {
    fontSize: 90,
    primary: "&H00141414",
    outline: "&H00FFFFFF",
    back: "&H00000000",
    bold: -1,
    borderStyle: 1,
    outlineWidth: 0,
    shadow: 0,
    marginV: 0,
    uppercase: true,
  },
  minimal: {
    fontSize: 60,
    primary: "&H00555555", // grey
    outline: "&H00FFFFFF",
    back: "&H00000000",
    bold: 0,
    borderStyle: 1,
    outlineWidth: 0,
    shadow: 0,
    marginV: 0,
    uppercase: false,
  },
  highlight: {
    fontSize: 76,
    primary: "&H00FFFFFF", // white text on an accent box
    outline: "&H00213CCE", // vermilion (BGR) — box colour via BorderStyle 3
    back: "&H00213CCE",
    bold: -1,
    borderStyle: 3,
    outlineWidth: 6,
    shadow: 0,
    marginV: 0,
    uppercase: false,
  },
};

export type CaptionLayout = "crop" | "fit";

export interface AssOptions {
  style: CaptionStyle;
  title?: string;
  titleDurationSec?: number; // crop layout only: how long the title shows
  clipDurationSec: number;
  /** Bands around a fitted video. Omit for the crop layout (text over video). */
  regions?: { title: TextRegion; caption: TextRegion };
}

const MAX_CAPTION_LINES = 2;

function presetFor(style: CaptionStyle, layout: CaptionLayout): StylePreset {
  const presets = layout === "fit" ? FIT_STYLE_PRESETS : STYLE_PRESETS;
  return presets[style] ?? presets.classic;
}

function captionBox(preset: StylePreset, maxWidth: number, maxHeight: number): FitBox {
  return {
    maxWidth: maxWidth - 2 * (preset.outlineWidth + preset.shadow),
    maxHeight,
    weight: preset.bold ? "bold" : "regular",
    fontSize: preset.fontSize,
    minFontSize: 32,
    preferredLines: MAX_CAPTION_LINES,
  };
}

const CAPTION_WIDTH = TARGET_WIDTH - 2 * APP_UI.side;

/** Does this caption fit on two lines without shrinking? */
export function captionFits(style: CaptionStyle, layout: CaptionLayout) {
  const preset = presetFor(style, layout);
  const box = captionBox(preset, CAPTION_WIDTH, Infinity);
  return (text: string): boolean => {
    const { lines, fontSize } = fitText(preset.uppercase ? text.toUpperCase() : text, box);
    return fontSize === preset.fontSize && lines.length <= MAX_CAPTION_LINES;
  };
}

/** Lines joined for ASS, overriding the style's font size only when it shrank. */
function assLines({ lines, fontSize }: FittedText, styleSize: number): string {
  const size = fontSize === styleSize ? "" : `{\\fs${fontSize}}`;
  return size + lines.join("\\N");
}

const TITLE = {
  fit: { fontSize: 64, minFontSize: 36 },
  crop: { fontSize: 72, minFontSize: 40 },
};

/**
 * Render captions plus a hook/title as an ASS document sized to the 1080x1920
 * output. Text is measured before it is placed: titles wrap and shrink to stay
 * entirely inside their region, whatever their length.
 *  - with `regions`: dark text on the solid bands around a fitted video
 *  - without:        light outlined text drawn over a cropped video
 */
export function renderAss(cues: CaptionCue[], opts: AssOptions): string {
  const { regions } = opts;
  const layout: CaptionLayout = regions ? "fit" : "crop";
  const preset = presetFor(opts.style, layout);
  const titleSize = TITLE[layout].fontSize;

  const captionStyle = [
    "Caption", FONT_FAMILY, preset.fontSize, preset.primary, "&H000000FF", preset.outline,
    preset.back, preset.bold, 0, 0, 0, 100, 100, 0, 0, preset.borderStyle, preset.outlineWidth,
    preset.shadow, regions ? 5 : 2, 0, 0, regions ? 0 : Math.max(preset.marginV, APP_UI.bottom), 1,
  ];
  const titleStyle = regions
    ? ["Title", FONT_FAMILY, titleSize, "&H00161616", "&H000000FF", "&H00FFFFFF", "&H00000000",
        -1, 0, 0, 0, 100, 100, 0, 0, 1, 0, 0, 5, 0, 0, 0, 1]
    : ["Title", FONT_FAMILY, titleSize, "&H0000FFFF", "&H000000FF", "&H00000000", "&H80000000",
        -1, 0, 0, 0, 100, 100, 0, 0, 1, 6, 2, 8, 0, 0, APP_UI.top + 10, 1];

  // In the fit layout each event is centred in its region.
  const place = (r: TextRegion | undefined) =>
    r ? `{\\an5\\pos(${TARGET_WIDTH / 2},${Math.round((r.top + r.bottom) / 2)})}` : "";
  const height = (r: TextRegion | undefined, fallback: number) => (r ? r.bottom - r.top : fallback);

  const events: string[] = [];
  const title = escapeAssText(opts.title ?? "").toUpperCase();
  if (title) {
    const fitted = fitText(title, {
      ...TITLE[layout],
      maxWidth: (regions?.title.maxWidth ?? TARGET_WIDTH - 2 * 60) - (regions ? 0 : 16),
      maxHeight: height(regions?.title, 400),
      weight: "bold",
      preferredLines: 3,
    });
    const shownFor = regions
      ? opts.clipDurationSec
      : Math.min(opts.clipDurationSec, opts.titleDurationSec ?? 4);
    events.push(
      `Dialogue: 0,${assTime(0)},${assTime(shownFor)},Title,,0,0,0,,${place(regions?.title)}${assLines(fitted, titleSize)}`,
    );
  }

  const box = captionBox(
    preset,
    regions?.caption.maxWidth ?? CAPTION_WIDTH,
    height(regions?.caption, 400),
  );
  for (const cue of cues) {
    const text = escapeAssText(cue.text);
    const fitted = fitText(preset.uppercase ? text.toUpperCase() : text, box);
    events.push(
      `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Caption,,0,0,0,,${place(regions?.caption)}${assLines(fitted, preset.fontSize)}`,
    );
  }

  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${TARGET_WIDTH}`,
    `PlayResY: ${TARGET_HEIGHT}`,
    "ScaledBorderAndShadow: yes",
    "WrapStyle: 2", // we choose every line break
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: ${captionStyle.join(",")}`,
    `Style: ${titleStyle.join(",")}`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
    "",
  ].join("\n");
}
