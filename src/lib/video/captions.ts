import type { CaptionLook, CaptionStyle } from "@/types";
import { litSteps, type CaptionCue } from "./caption-cues";
import { defaultLook, HIGHLIGHT_COLORS } from "./caption-look";
import { fontFamily, textWidth, typeMetrics, type FontWeight } from "./fonts";
import { APP_UI, TARGET_HEIGHT, TARGET_WIDTH, type TextPlan, type TextRegion } from "./framing";
import { fitText, type FitBox, type FittedText } from "./text-layout";

/*
 * How captions and the title look: an ASS subtitle document that ffmpeg burns
 * into the video. Which words appear when is decided in caption-cues.ts.
 */

type VisibleStyle = Exclude<CaptionStyle, "none">;

/** What is behind the text: a light or dark band, or the picture itself. */
export type Backdrop = "light" | "dark" | "video";

interface StylePreset {
  font: FontWeight;
  fontSize: number;
  uppercase: boolean;
  /** Mark the spoken word with a box behind it instead of a text colour. */
  box?: boolean;
  /** Outline that keeps the letters apart from the picture, in pixels. */
  outline: number;
}

const STYLES: Record<VisibleStyle, StylePreset> = {
  classic: { font: "heavy", fontSize: 126, uppercase: false, outline: 7 },
  bold: { font: "impact", fontSize: 172, uppercase: true, outline: 8 },
  highlight: { font: "heavy", fontSize: 118, uppercase: false, box: true, outline: 6 },
  minimal: { font: "semibold", fontSize: 100, uppercase: false, outline: 4 },
};
const SIZES = { small: 0.8, medium: 1, large: 1.22 };

const INK = "#161616";
const WHITE = "#FFFFFF";
const TEXT_COLOR: Record<Backdrop, string> = { light: INK, dark: WHITE, video: WHITE };
/** The highlight when no colour was picked: the app's red, or yellow on a picture. */
const AUTO_COLOR = { light: "red", dark: "yellow", video: "yellow" } as const;

function preset(style: CaptionStyle, look: CaptionLook): StylePreset {
  const base = STYLES[style as VisibleStyle] ?? STYLES.classic;
  return { ...base, fontSize: Math.round(base.fontSize * SIZES[look.size ?? "medium"]) };
}

function highlightColor(look: CaptionLook, backdrop: Backdrop): string {
  const name = !look.color || look.color === "auto" ? AUTO_COLOR[backdrop] : look.color;
  return HIGHLIGHT_COLORS[name][backdrop === "light" ? "onLight" : "onDark"];
}

/** Black or white, whichever is easier to read on this colour. */
function readableOn(color: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  return 0.299 * r! + 0.587 * g! + 0.114 * b! > 150 ? INK : WHITE;
}

// --- laying out ---------------------------------------------------------------

const MAX_CAPTION_LINES = 2;
const CAPTION_WIDTH = TARGET_WIDTH - 2 * APP_UI.side;

function captionBox(p: StylePreset, region: { maxWidth: number; height: number }): FitBox {
  return {
    maxWidth: region.maxWidth,
    maxHeight: region.height,
    weight: p.font,
    fontSize: p.fontSize,
    minFontSize: 40,
    preferredLines: MAX_CAPTION_LINES,
  };
}

/** Does this caption fit on two lines without shrinking? */
export function captionFits(style: CaptionStyle, look: CaptionLook = {}) {
  const p = preset(style, look);
  const box = captionBox(p, { maxWidth: CAPTION_WIDTH, height: Infinity });
  return (text: string): boolean => {
    const { lines, fontSize } = fitText(p.uppercase ? text.toUpperCase() : text, box);
    return fontSize === p.fontSize && lines.length <= MAX_CAPTION_LINES;
  };
}

interface PlacedLine {
  text: string;
  left: number;
  width: number;
  baseline: number;
}

/** Give each line its place, the block centred in the region or at its bottom. */
function placeLines(
  { lines, fontSize }: FittedText,
  weight: FontWeight,
  region: TextRegion,
  anchor: "center" | "bottom",
): PlacedLine[] {
  const { lineStep, capHeight, em } = typeMetrics(fontSize, weight);
  const height = capHeight + (lines.length - 1) * lineStep;
  const top =
    anchor === "center"
      ? (region.top + region.bottom - height) / 2
      : region.bottom - 0.5 * em - height; // room for a "g", and air
  return lines.map((text, i) => {
    const width = textWidth(text, fontSize, weight);
    return { text, width, left: (TARGET_WIDTH - width) / 2, baseline: top + capHeight + i * lineStep };
  });
}

// --- ASS ----------------------------------------------------------------------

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

/** "#RRGGBB" the way ASS writes it, blue first. */
const assColor = (hex: string) => `&H${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&`;

/** Bottom to top: what is drawn over what. */
const LAYER = { shadow: 0, box: 1, text: 2 };

const event = (layer: number, start: number, end: number, style: string, text: string) =>
  assTime(start) === assTime(end)
    ? []
    : [`Dialogue: ${layer},${assTime(start)},${assTime(end)},${style},,0,0,0,,${text}`];

/** Tags that put a line exactly in its place, whatever the renderer's line height. */
function at(line: PlacedLine, fontSize: number, weight: FontWeight): string {
  const y = line.baseline - typeMetrics(fontSize, weight).middle;
  return `\\an5\\pos(${TARGET_WIDTH / 2},${y.toFixed(1)})\\fs${fontSize}`;
}

/** A filled rectangle with rounded corners. */
function roundedBox(x0: number, y0: number, x1: number, y1: number, radius: number, color: string): string {
  const [l, t, r, b, q] = [x0, y0, x1, y1, radius].map(Math.round) as [number, number, number, number, number];
  const k = Math.round(q * 0.45); // the control points of a quarter circle
  const path = [
    `m ${l + q} ${t}`,
    `l ${r - q} ${t} b ${r - k} ${t} ${r} ${t + k} ${r} ${t + q}`,
    `l ${r} ${b - q} b ${r} ${b - k} ${r - k} ${b} ${r - q} ${b}`,
    `l ${l + q} ${b} b ${l + k} ${b} ${l} ${b - k} ${l} ${b - q}`,
    `l ${l} ${t + q} b ${l} ${t + k} ${l + k} ${t} ${l + q} ${t}`,
  ].join(" ");
  return `{\\an7\\pos(0,0)\\bord0\\shad0\\1c${assColor(color)}\\p1}${path}{\\p0}`;
}

/** A box around words `from`..`to` of a line. */
function wordBox(line: PlacedLine, from: number, to: number, size: number, font: FontWeight, color: string) {
  const words = line.text.split(" ");
  const before = words.slice(0, from).map((w) => `${w} `).join("");
  const left = line.left + textWidth(before, size, font);
  const right = left + textWidth(words.slice(from, to + 1).join(" "), size, font);
  const { em, capHeight } = typeMetrics(size, font);
  return roundedBox(
    left - 0.14 * em, line.baseline - capHeight - 0.2 * em,
    right + 0.14 * em, line.baseline + 0.24 * em, 0.18 * em, color,
  );
}

function captionEvents(
  cue: CaptionCue,
  p: StylePreset,
  look: Required<CaptionLook>,
  region: TextRegion,
  backdrop: Backdrop,
): string[] {
  const text = escapeAssText(cue.text);
  const fitted = fitText(
    p.uppercase ? text.toUpperCase() : text,
    captionBox(p, { maxWidth: region.maxWidth, height: region.bottom - region.top }),
  );
  const { fontSize } = fitted;
  const lines = placeLines(fitted, p.font, region, "center");
  const events: string[] = [];

  if (backdrop === "video") {
    // A soft shadow under the outline keeps white letters clear of bright footage.
    for (const line of lines) {
      const soft = `\\bord${p.outline + 3}\\blur9\\1a&HFF&\\3c&H000000&\\3a&H50&`;
      events.push(...event(LAYER.shadow, cue.start, cue.end, "Caption", `{${at(line, fontSize, p.font)}${soft}}${line.text}`));
    }
  }

  const shown = lines.reduce((n, l) => n + l.text.split(" ").length, 0);
  // A word so long that it was broken up can't be told apart on screen.
  const follow = look.mode === "word" && cue.words.length === shown;
  const steps = follow ? litSteps(cue) : [{ start: cue.start, end: cue.end, lit: [] }];
  const color = highlightColor(look, backdrop);
  const on = p.box
    ? `{\\1c${assColor(readableOn(color))}\\bord0}`
    : `{\\1c${assColor(color)}}`;
  const off = `{\\1c${assColor(TEXT_COLOR[backdrop])}\\bord${backdrop === "video" ? p.outline : 0}}`;

  for (const { start, end, lit } of steps) {
    let index = 0; // of the word, counted across the lines
    for (const line of lines) {
      const words = line.text.split(" ");
      const first = index;
      index += words.length;
      const here = lit.map((i) => i - first).filter((i) => i >= 0 && i < words.length);
      if (p.box && here.length > 0) {
        const box = wordBox(line, here[0]!, here[here.length - 1]!, fontSize, p.font, color);
        events.push(...event(LAYER.box, start, end, "Caption", box));
      }
      const marked = words.map((w, i) => (here.includes(i) ? `${on}${w}${off}` : w)).join(" ");
      events.push(...event(LAYER.text, start, end, "Caption", `{${at(line, fontSize, p.font)}}${off}${marked}`));
    }
  }
  return events;
}

const TITLE = { font: "heavy", fontSize: 96, minFontSize: 52 } as const;

function titleEvents(title: string, region: TextRegion, backdrop: Backdrop, shownFor: number): string[] {
  const text = escapeAssText(title);
  if (!text) return [];
  const { font } = TITLE;
  const onVideo = backdrop === "video";
  const fitted = fitText(text, {
    maxWidth: region.maxWidth - (onVideo ? 40 : 0),
    maxHeight: region.bottom - region.top,
    weight: font,
    fontSize: TITLE.fontSize,
    minFontSize: TITLE.minFontSize,
    preferredLines: 3,
  });
  const { fontSize } = fitted;
  const { em, capHeight } = typeMetrics(fontSize, font);
  // Over a picture each line gets a white label; on a band it needs none.
  return placeLines(fitted, font, region, onVideo ? "center" : "bottom").flatMap((line) => [
    ...(onVideo
      ? event(LAYER.box, 0, shownFor, "Title", roundedBox(
          line.left - 0.34 * em, line.baseline - capHeight - 0.24 * em,
          line.left + line.width + 0.34 * em, line.baseline + 0.27 * em, 0.16 * em, WHITE,
        ))
      : []),
    ...event(LAYER.text, 0, shownFor, "Title",
      `{${at(line, fontSize, font)}\\1c${assColor(onVideo ? INK : TEXT_COLOR[backdrop])}}${line.text}`),
  ]);
}

export interface AssOptions {
  style: CaptionStyle;
  look?: CaptionLook;
  title?: string;
  clipDurationSec: number;
  /** Where the text goes, see framing.ts. */
  plan: TextPlan;
  /** Colour of the bands around a fitted video, or null when it fills the frame. */
  band: "light" | "dark" | null;
}

/** Over a full-frame video the title steps aside after this long. */
const TITLE_SECONDS = 4;

/**
 * Captions plus a title as an ASS document sized to the 1080x1920 output. Text is
 * measured before it is placed: it wraps and shrinks to stay inside its region.
 */
export function renderAss(cues: CaptionCue[], opts: AssOptions): string {
  const { plan, band, clipDurationSec } = opts;
  const look = { ...defaultLook(opts.style), ...opts.look };
  const p = preset(opts.style, look);
  const backdrop = plan.captionOnVideo || !band ? "video" : band;
  const style = (name: string, weight: FontWeight, size: number) =>
    `Style: ${name},${fontFamily(weight)},${size},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1`;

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
    style("Caption", p.font, p.fontSize),
    style("Title", TITLE.font, TITLE.fontSize),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...(plan.title
      ? titleEvents(
          opts.title ?? "",
          plan.title,
          band ?? "video",
          band ? clipDurationSec : Math.min(clipDurationSec, TITLE_SECONDS),
        )
      : []),
    ...cues.flatMap((cue) => captionEvents(cue, p, look, plan.caption, backdrop)),
    "",
  ].join("\n");
}
