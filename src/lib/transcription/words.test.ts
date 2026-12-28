import { describe, it, expect } from "vitest";
import { wordsFromTokens } from "./local-provider";
import { restorePunctuation } from "./openai-provider";
import { alignToSound } from "./timing";

describe("wordsFromTokens", () => {
  const r = {
    tokens: [" we", "'", "re", " at", " ", "5", "5", ".", " O", "h"],
    timestamps: [1, 1.08, 1.16, 1.4, 1.8, 1.88, 2.0, 2.4, 3, 3.08],
    durations: [0.08, 0, 0.08, 0.1, 0.08, 0.08, 0.16, 0.4, 0.08, 0.2],
  };
  it("joins pieces into words, exactly as written", () => {
    expect(wordsFromTokens(r).map((w) => w.text)).toEqual(["we're", "at", "55.", "Oh"]);
  });
  it("times a word by its sounds, not by the full stop after it", () => {
    expect(wordsFromTokens(r)[2]).toEqual({ text: "55.", start: 1.8, end: 2.16 });
  });
  it("puts times on the video's clock", () => {
    expect(wordsFromTokens(r, 100)[3]).toEqual({ text: "Oh", start: 103, end: 103.28 });
  });
});

describe("restorePunctuation", () => {
  const plain = (s: string) => s.split(" ").map((text, i) => ({ text, start: i, end: i + 1 }));
  const restore = (words: string, text: string) =>
    restorePunctuation(plain(words), text).map((w) => w.text).join(" ");

  it("gives Whisper's bare words their punctuation and capitals back", () => {
    expect(restore("so i said no you didn't", "So, I said: “No! You didn't.”")).toBe(
      "So, I said: “No! You didn't.”",
    );
  });
  it("keeps every word when the text differs, and recovers after it", () => {
    expect(restore("we paid twenty dollars for it", "We paid $20 for it.")).toBe(
      "We paid twenty dollars for it.",
    );
  });
});

describe("alignToSound", () => {
  /** Quiet hiss, with a tone wherever `loud` says. */
  const sound = (sec: number, loud: [number, number][]) =>
    Int16Array.from({ length: sec * 16_000 }, (_, i) => {
      const t = i / 16_000;
      return (loud.some(([a, b]) => t >= a && t < b) ? 8000 : 60) * Math.sin(i / 5);
    });

  it("ends a word before a pause where its sound ends, and starts the next one with its sound", () => {
    const pcm = sound(4, [[0.5, 1], [2.2, 2.6]]);
    const [a, b] = alignToSound([{ text: "firework", start: 0.5, end: 1.6 }, { text: "Or", start: 2.0, end: 2.6 }], pcm);
    expect(a).toMatchObject({ start: expect.closeTo(0.5, 1), end: expect.closeTo(1.06, 1) });
    expect(b!.start).toBeCloseTo(2.16, 1);
  });
  it("leaves words inside a sentence, and words it can't tell from the noise, alone", () => {
    const flowing = [{ text: "one", start: 0.5, end: 0.8 }, { text: "two", start: 0.8, end: 1.1 }, { text: "six", start: 1.1, end: 1.4 }];
    expect(alignToSound(flowing, sound(3, [[0.5, 1.4]]))[1]).toEqual(flowing[1]);
    const drowned = [{ text: "word", start: 1, end: 1.5 }];
    expect(alignToSound(drowned, sound(3, [[0, 3]]))).toEqual(drowned);
    expect(alignToSound([{ text: "past", start: 5, end: 6 }], sound(3, []))).toHaveLength(1);
  });
});
