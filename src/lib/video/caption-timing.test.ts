import { describe, it, expect } from "vitest";
import type { Transcript, TranscriptWord } from "@/types";
import { buildCaptionCues, litSteps } from "./caption-cues";
import { captionFits } from "./captions";

const timed = (words: TranscriptWord[]): Transcript => ({
  text: words.map((w) => w.text).join(" "),
  durationSec: 60,
  segments: [{ text: "", start: 0, end: 60, words }],
});
/** Evenly spoken words, 0.3s each. */
const say = (text: string, from = 0, each = 0.3): TranscriptWord[] =>
  text.split(" ").map((t, i) => ({ text: t, start: from + i * each, end: from + (i + 1) * each - 0.02 }));
const texts = (s: string, o = {}) => buildCaptionCues(timed(say(s)), 0, 60, o).map((c) => c.text);

describe("caption timing", () => {
  it("shows each caption exactly when its first word is spoken", () => {
    const words = say("one two three four five six seven eight nine ten", 12);
    const cues = buildCaptionCues(timed(words), 10, 30);
    for (const cue of cues) {
      const first = words.find((w) => w.text === cue.text.split(" ")[0])!;
      expect(cue.start).toBeCloseTo(first.start - 10, 5);
    }
  });

  it("never shows two captions at once, even if word timings overlap", () => {
    const words = say("a b c d e f g h i j k l").map((w) => ({ ...w, end: w.end + 0.6 }));
    const cues = buildCaptionCues(timed(words), 0, 20);
    cues.slice(1).forEach((c, i) => expect(c.start).toBeGreaterThanOrEqual(cues[i]!.end));
  });

  it("holds through a short breath but clears in a real silence", () => {
    const words = [...say("so I waited there", 0), ...say("for a sign", 1.5), ...say("nothing came", 8)];
    const cues = buildCaptionCues(timed(words), 0, 20);
    const beforeSilence = cues.find((c) => c.text.endsWith("sign"))!;
    expect(beforeSilence.end).toBeLessThan(3);
    const [first, second] = cues;
    expect(first!.end).toBeCloseTo(second!.start, 5);
  });

  it("leaves a lone word up long enough to read when nothing follows", () => {
    const words = [{ text: "Yellow.", start: 1, end: 1.2 }, ...say("What now?", 5)];
    const [cue] = buildCaptionCues(timed(words), 0, 20);
    expect(cue!.end - cue!.start).toBeCloseTo(0.8, 5);
  });

  it("delays the next caption, but unnoticeably, when a word was said in a flash", () => {
    const words = [{ text: "Nice.", start: 1, end: 1.2 }, ...say("So anyway that happened", 1.26)];
    const [nice, next] = buildCaptionCues(timed(words), 0, 20);
    expect(nice!.end - nice!.start).toBeCloseTo(0.32, 5);
    expect(next!.start - 1.26).toBeLessThanOrEqual(0.08);
  });

  it("leaves out the tail of a word that belongs to the previous sentence", () => {
    const words = [{ text: "goodbye.", start: 4.2, end: 5.05 }, ...say("Hello again", 5.1)];
    expect(buildCaptionCues(timed(words), 5, 10)[0]!.text).toBe("Hello again");
  });
});

describe("caption grouping", () => {
  it.each([
    ["It was called Mark I at Harvard", ["It was called", "Mark I at Harvard"]],
    ["the elephants in front of the big house", ["the elephants in front", "of the big house"]],
    ["to get a clean shot without waiting for it", ["to get a clean shot", "without waiting for it"]],
    ["a lot tighter than I was expecting it", ["a lot tighter", "than I was expecting it"]],
  ])("breaks where a reader would: %s", (sentence, expected) => {
    expect(texts(sentence)).toEqual(expected);
  });
  it("doesn't leave a caption hanging on a word that needs the next one", () => {
    const cues = texts("we put the last of the money on a horse that we had never seen in our lives");
    for (const c of cues) expect(c).not.toMatch(/ (the|a|of|our|we|on|in|that)$/);
  });
  it("doesn't run one sentence into the next, but isn't fooled by an abbreviation", () => {
    expect(texts("It failed. Then we won.")).toEqual(["It failed.", "Then we won."]);
    expect(texts("I met Dr. Jones there")).toEqual(["I met Dr. Jones there"]);
  });
  it("omits sound and speaker tags but keeps censored words", () => {
    expect(texts("[Music] >> what the [__] man [Laughter]")).toEqual(["what the [__] man"]);
  });
  it.each(["classic", "bold", "minimal", "highlight"] as const)(
    "makes shorter captions rather than a third line (%s)",
    (style) => {
      const fits = captionFits(style, { size: "large" });
      const cues = texts("extraordinarily counterintuitive entrepreneurship recommendations notwithstanding", { fits });
      for (const c of cues.filter((c) => c.includes(" "))) expect(fits(c)).toBe(true);
      expect(cues.join(" ").split(" ")).toHaveLength(5);
    },
  );
  it("never puts two people's words in one caption", () => {
    expect(texts("are you sure >> yes I am >> okay")).toEqual(["are you sure", "yes I am", "okay"]);
  });
});

describe("the word being spoken", () => {
  const steps = (words: TranscriptWord[]) => litSteps(buildCaptionCues(timed(words), 0, 60)[0]!);

  it("follows the voice, and the steps cover the caption without a gap", () => {
    const words = [
      { text: "So", start: 0.4, end: 0.6 }, { text: "we", start: 0.6, end: 0.75 },
      { text: "actually", start: 0.75, end: 1.2 }, { text: "won.", start: 1.28, end: 1.6 },
    ];
    const s = steps(words);
    expect(s.map((x) => [x.lit, x.start])).toEqual([[[0], 0.4], [[1], 0.6], [[2], 0.75], [[3], 1.28], [[], expect.closeTo(1.68, 5)]]);
    s.slice(1).forEach((x, i) => expect(x.start).toBe(s[i]!.end));
  });

  it("goes dark in a pause instead of staying on the last word", () => {
    const s = steps([{ text: "well", start: 0, end: 0.3 }, { text: "maybe", start: 0.8, end: 1.2 }]);
    expect(s[1]).toEqual({ start: expect.closeTo(0.38, 5), end: 0.8, lit: [] });
  });

  it("never flashes: short words get a little longer, and only a burst goes together", () => {
    const burst = say("it is a big deal", 0, 0.08);
    const s = steps(burst);
    expect(s.flatMap((x) => x.lit)).toEqual([0, 1, 2, 3, 4]);
    for (const x of s) {
      expect(x.end - x.start).toBeGreaterThanOrEqual(0.1 - 1e-9);
      if (x.lit.length > 0) expect(x.start - burst[x.lit[0]!]!.start).toBeLessThanOrEqual(0.08 + 1e-9);
    }
  });
});
