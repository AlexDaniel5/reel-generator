import { describe, expect, it } from "vitest";
import type { TranscriptWord } from "@/types";
import { apartFromSpecks, type ScreenLine, type ScreenSample } from "./screen-text";
import { covers, marginsIn } from "./cover";
import { findSourceCaptions, judge, mayHaveCaptions, tooLargeToCover, type SourceCaptions } from "./source-captions";

const SPEECH =
  "especially if you're going to a popular place early mornings give you softer lighting and usually " +
  "less crowds which means you have a bigger chance to get a clean shot without waiting for the right moment";
/** Two words a second. */
const words: TranscriptWord[] = SPEECH.split(" ").map((text, i) => ({ text, start: i / 2, end: i / 2 + 0.4 }));
const seconds = Array.from({ length: Math.floor(words.length / 2) }, (_, i) => i);
/** What is being said around a moment, as a caption would show it. */
const caption = (at: number, count = 5) =>
  words.slice(Math.floor((at * 2) / count) * count, Math.floor((at * 2) / count) * count + count).map((w) => w.text).join(" ");

const line = (text: string, y = 0.8, h = 0.05, x0 = 0.3, x1 = 0.7): ScreenLine => ({ text, x0, x1, y0: y - h / 2, y1: y + h / 2 });
const screen = (lines: (at: number) => ScreenLine[]): ScreenSample[] => seconds.map((at) => ({ at, lines: lines(at) }));
const find = (lines: (at: number) => ScreenLine[]) => findSourceCaptions(screen(lines), words, 1);

describe("telling captions from other text in the picture", () => {
  it("finds them by what is being said", () => {
    const found = find((at) => [line(caption(at))])!;
    expect(found.coverage).toBe(1);
    expect(found.accuracy).toBeGreaterThan(0.95);
    expect(found.seen).toHaveLength(seconds.length);
  });
  it("suspects them at a glance, and only then", () => {
    const glance = (lines: (at: number) => ScreenLine[]) => screen(lines).filter((s) => s.at % 2 === 0);
    expect(mayHaveCaptions(glance((at) => (at === 6 ? [line(caption(at))] : [])), words)).toBe(true);
    expect(mayHaveCaptions(glance(() => [line("GREAT BIG STORY"), line("to a")]), words)).toBe(false);
    expect(mayHaveCaptions(glance(() => []), words)).toBe(false);
  });
  it("in spite of letters that were misread and frames that couldn't be read", () => {
    const found = find((at) => (at % 5 === 4 ? [] : [line(caption(at).replace(/lighting/, "lightmg").replace(/popular/, "popuiar"))]))!;
    expect(found.coverage).toBeGreaterThan(0.7);
    expect(found.accuracy).toBeGreaterThan(0.85);
  });
  it("one word at a time, too", () => {
    expect(find((at) => [line(words[at * 2]!.text.toUpperCase(), 0.6, 0.08, 0.35, 0.65)])).not.toBeNull();
  });
  it.each([
    ["signs and logos", () => [line("GREAT BIG STORY", 0.1), line("HOLLYWOOD", 0.4)]],
    ["a title that is read out", () => [line("clean shot without waiting for the right moment", 0.2)]],
    ["text that scrolls by", (at: number) => [line(`whether tis nobler in the mind ${at}`, 0.9 - at / 30), line(`slings and arrows ${at}`, 0.95 - at / 30)]],
    ["a single word that is also said", (at: number) => (at === 3 ? [line("place")] : [])],
    ["small words that are always said", (at: number) => [line(["to you", "a the", "if you", "a to"][at % 4]!)]],
    ["nothing", () => []],
  ])("not %s", (_, lines) => {
    expect(find(lines as (at: number) => ScreenLine[])).toBeNull();
  });
  it("without the specks beside them that look like letters", () => {
    const word = (text: string, x0: number, x1: number, y0 = 100, y1 = 120) => ({ text, bbox: { x0, x1, y0, y1 } });
    const own = [word("which", 300, 360), word("means", 368, 440), word("I", 448, 452), word("have", 460, 510)];
    const specks = [word("4", 40, 50), word("y", 555, 560), word("a", 700, 710), word("J", 440, 446, 60, 160)];
    expect(apartFromSpecks([...specks, ...own]).map((w) => w.map((x) => x.text).join(" "))).toEqual(["4", "which means I have", "y", "a"]);
    const found = find((at) => [line(caption(at)), line("a ry", 0.8, 0.05, 0.85, 0.9)])!;
    for (const s of found.seen) expect(s.box.x1).toBeLessThan(0.75);
  });
  it("keeps other text out of their place and size", () => {
    const found = find((at) => [line(caption(at)), line("popular place mornings", 0.15), line("SUBSCRIBE", 0.95)])!;
    for (const s of found.seen) expect(s.box.y0).toBeGreaterThan(0.7);
    for (const s of found.seen) expect(s.box.y1).toBeLessThan(0.9);
  });
});

describe("whether they will do", () => {
  const whole = { x: 0, y: 656, width: 1080, height: 608 }; // a wide video, fitted
  const zoomed = { x: -1167, y: 0, width: 3413, height: 1920 }; // the same, cropped
  const free = { top: 130, bottom: 1600 };
  const good = find((at) => [line(caption(at), 0.8, 0.06)])!;
  const verdict = (change: Partial<SourceCaptions>, placed = whole) => judge({ ...good, ...change }, placed, free);

  it("they stay if they can be read", () => {
    expect(verdict({})).toEqual({ keep: true });
  });
  it.each([
    ["too small", { lineHeight: 0.032 }, whole], // reel 5: 19 pixels
    ["cut off", {}, zoomed],
    ["behind the app", {}, { x: 0, y: 280, width: 1080, height: 1640 }],
    ["incomplete", { coverage: 0.4 }, whole],
    ["inaccurate", { accuracy: 0.5 }, whole],
  ] as const)("they are replaced if %s", (because, change, placed) => {
    expect(verdict(change, placed)).toEqual({ keep: false, because });
  });
});

describe("hiding them", () => {
  const found = find((at) => (at >= 5 && at <= 8 ? [] : [line(caption(at), 0.8, 0.04, at % 2 ? 0.2 : 0.4, at % 2 ? 0.8 : 0.6)]))!;
  const clip = { start: 0, end: seconds.length };
  const parts = covers(found, 1, clip);
  it("covers each one whole, from before it was first seen until after it was last", () => {
    for (const { at, box } of found.seen) {
      for (const t of [at - 0.99, at, at + 0.99].filter((t) => t >= 0)) {
        expect(
          parts.some((c) => c.start <= t && t <= c.end && c.x0 < box.x0 && c.x1 > box.x1 && c.y0 < box.y0 && c.y1 > box.y1),
          `${t}`,
        ).toBe(true);
      }
    }
  });
  it("leaves the picture alone while there is none, and never more than a strip of it", () => {
    expect(parts.some((c) => c.start < 7 && c.end > 6)).toBe(false);
    for (const c of parts) expect(c.y1 - c.y0).toBeLessThan(0.08);
  });
  it("goes on where one was missed, which would show up beside ours", () => {
    const missed = { ...found, seen: found.seen.filter((s) => s.at !== 11 && s.at !== 12 && s.at > 1) };
    const parts = covers(missed, 1, clip);
    for (const { at, box } of found.seen) {
      expect(parts.some((c) => c.start <= at && at <= c.end && c.x0 < box.x0 && c.x1 > box.x1), `${at}`).toBe(true);
    }
  });
  it("allows for a word at the end that wasn't read", () => {
    const seen = found.seen.map((s) => (s.at === 3 ? { ...s, box: { ...s.box, x0: 0.35 } } : s));
    for (const c of covers({ ...found, seen }, 1, clip).filter((c) => c.start <= 3 && c.end >= 3)) {
      expect(c.x0).toBeLessThan(0.2);
    }
  });
  it("takes in the plate they stand on, but no edge of what is behind them", () => {
    const W = 200;
    const H = 100;
    const box = { x0: 0.3, x1: 0.7, y0: 0.7, y1: 0.8 }; // 60-140, 70-80
    const picture = (value: (x: number, y: number) => number) => ({
      box,
      frame: Uint8Array.from({ length: W * H }, (_, i) => value(i % W, Math.floor(i / W))),
    });
    const plate = picture((x, y) => (x >= 55 && x < 145 && y >= 65 && y < 83 ? 20 : 120));
    const horizon = picture((x, y) => (y < 66 ? 200 : 60));
    const plain = picture(() => 120);
    const on = marginsIn([plate, plate, plain], W, H, 10);
    for (const [side, reach] of [["above", 0.5], ["below", 0.3], ["beside", 0.5]] as const) {
      expect(on[side], side).toBeGreaterThan(reach);
      expect(on[side], side).toBeLessThan(reach + 0.45);
    }
    expect(marginsIn([horizon, plain, plain], W, H, 10)).toEqual({ above: 0.35, below: 0.35, beside: 0.5 });
  });
  it("isn't done to captions that fill the picture", () => {
    expect(tooLargeToCover(found)).toBe(false);
    expect(tooLargeToCover(find((at) => [line(caption(at), 0.5, 0.4, 0.05, 0.95)])!)).toBe(true);
  });
});
