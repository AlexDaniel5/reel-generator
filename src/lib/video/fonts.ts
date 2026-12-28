import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The caption fonts ship with the app rather than coming from the host. Text is
 * laid out by measuring these exact files, so whether it fits can't depend on
 * what happens to be installed where the clip is rendered.
 */
export const FONTS_DIR = path.resolve(process.cwd(), "assets/fonts");

/*
 * `leading`: distance between lines, as a part of the font size. libass would use
 * the whole size, which leaves gaps in captions wide enough to lose the thread.
 * `capHeight`: height of a capital, as a part of the em.
 */
const FONTS = {
  bold: { file: "DejaVuSans-Bold.ttf", family: "DejaVu Sans", leading: 1, capHeight: 0.73 },
  semibold: { file: "Montserrat-SemiBold.ttf", family: "Montserrat SemiBold", leading: 0.77, capHeight: 0.7 },
  heavy: { file: "Montserrat-ExtraBold.ttf", family: "Montserrat ExtraBold", leading: 0.74, capHeight: 0.7 },
  black: { file: "Montserrat-Black.ttf", family: "Montserrat Black", leading: 0.72, capHeight: 0.7 },
  impact: { file: "Anton-Regular.ttf", family: "Anton", leading: 0.62, capHeight: 0.86 },
} as const;
export type FontWeight = keyof typeof FONTS;

/** The name a subtitle file uses to ask for this font. */
export const fontFamily = (weight: FontWeight): string => FONTS[weight].family;

interface FontMetrics {
  /** Height of the font above the baseline, and of its em, at font size 1. */
  ascent: number;
  em: number;
  /** Advance width of a code point at font size 1, or null if not in the font. */
  advance(codePoint: number): number | null;
}

/** Read glyph widths from a TrueType file (tables: head, hhea, hmtx, OS/2, cmap). */
function parseFont(buf: Buffer): FontMetrics {
  const tables = new Map<string, number>();
  for (let i = 0; i < buf.readUInt16BE(4); i++) {
    const rec = 12 + i * 16;
    tables.set(buf.toString("latin1", rec, rec + 4), buf.readUInt32BE(rec + 8));
  }
  const at = (name: string) => {
    const offset = tables.get(name);
    if (offset === undefined) throw new Error(`Font has no ${name} table`);
    return offset;
  };

  // libass sizes text so that ascent + descent (not the em) equals the font size.
  const ascentUnits = buf.readUInt16BE(at("OS/2") + 74);
  const lineUnits = ascentUnits + buf.readUInt16BE(at("OS/2") + 76);
  const numWidths = buf.readUInt16BE(at("hhea") + 34);
  const hmtx = at("hmtx");

  // cmap format 4: segments of the Basic Multilingual Plane.
  const cmap = at("cmap");
  let sub = -1;
  for (let i = 0; i < buf.readUInt16BE(cmap + 2); i++) {
    const offset = cmap + buf.readUInt32BE(cmap + 4 + i * 8 + 4);
    if (buf.readUInt16BE(offset) === 4) sub = offset;
  }
  if (sub < 0) throw new Error("Font has no format 4 character map");
  const segX2 = buf.readUInt16BE(sub + 6);
  const ends = sub + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;

  const glyphFor = (cp: number): number => {
    if (cp > 0xffff) return 0;
    for (let s = 0; s < segX2; s += 2) {
      if (cp > buf.readUInt16BE(ends + s)) continue;
      const start = buf.readUInt16BE(starts + s);
      if (cp < start) return 0;
      const delta = buf.readUInt16BE(deltas + s);
      const range = buf.readUInt16BE(ranges + s);
      if (range === 0) return (cp + delta) & 0xffff;
      const glyph = buf.readUInt16BE(ranges + s + range + (cp - start) * 2);
      return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
    }
    return 0;
  };

  const cache = new Map<number, number | null>();
  return {
    ascent: ascentUnits / lineUnits,
    em: buf.readUInt16BE(at("head") + 18) / lineUnits,
    advance(cp) {
      const known = cache.get(cp);
      if (known !== undefined) return known;
      const glyph = glyphFor(cp);
      const width =
        glyph === 0 ? null : buf.readUInt16BE(hmtx + Math.min(glyph, numWidths - 1) * 4) / lineUnits;
      cache.set(cp, width);
      return width;
    },
  };
}

const loaded = new Map<FontWeight, FontMetrics>();
function metrics(weight: FontWeight): FontMetrics {
  let m = loaded.get(weight);
  if (!m) loaded.set(weight, (m = parseFont(readFileSync(path.join(FONTS_DIR, FONTS[weight].file)))));
  return m;
}

export interface TypeMetrics {
  /** Distance from one baseline to the next. */
  lineStep: number;
  /** Height of a capital letter. */
  capHeight: number;
  /** From the baseline up to the middle of the line as libass sees it (\\an5). */
  middle: number;
  em: number;
}

/** Vertical measurements in pixels at `fontSize`. */
export function typeMetrics(fontSize: number, weight: FontWeight): TypeMetrics {
  const { ascent, em } = metrics(weight);
  return {
    lineStep: FONTS[weight].leading * fontSize,
    capHeight: FONTS[weight].capHeight * em * fontSize,
    middle: (ascent - 0.5) * fontSize,
    em: em * fontSize,
  };
}

/** Width of `text` in pixels when drawn at `fontSize` by libass. */
export function textWidth(text: string, fontSize: number, weight: FontWeight): number {
  const m = metrics(weight);
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue; // joiners, variation selectors
    // Characters from a fallback font (emoji, CJK) are at most a full em wide,
    // and an em is never larger than the line height.
    units += m.advance(cp) ?? 1;
  }
  return units * fontSize;
}
