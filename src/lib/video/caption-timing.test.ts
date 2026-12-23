import { describe, it, expect } from "vitest";
import type { Transcript, TranscriptWord } from "@/types";
import { buildCaptionCues, captionFits, renderAss } from "./captions";

const timed = (words: TranscriptWord[]): Transcript => ({
  text: words.map((w) => w.text).join(" "),
  durationSec: 60,
  segments: [{ text: "", start: 0, end: 60, words }],
});
/** Evenly spoken words, 0.3s each. */
const say = (text: string, from = 0, each = 0.3): TranscriptWord[] =>
  text.split(" ").map((t, i) => ({ text: t, start: from + i * each, end: from + (i + 1) * each - 0.02 }));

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

  it("leaves out the tail of a word that belongs to the previous sentence", () => {
    const words = [{ text: "goodbye.", start: 4.2, end: 5.05 }, ...say("Hello again", 5.1)];
    expect(buildCaptionCues(timed(words), 5, 10)[0]!.text).toBe("Hello again");
  });
});

describe("caption grouping", () => {
  const texts = (s: string, o = {}) => buildCaptionCues(timed(say(s)), 0, 60, o).map((c) => c.text);

  it("splits six words 3 + 3, not 5 + 1", () => {
    expect(texts("we never saw it coming honestly")).toEqual(["we never saw", "it coming honestly"]);
  });
  it("doesn't run one sentence into the next", () => {
    expect(texts("It failed. Then we won.")).toEqual(["It failed.", "Then we won."]);
  });
  it("omits sound and speaker tags but keeps censored words", () => {
    expect(texts("[Music] >> what the [__] man [Laughter]")).toEqual(["what the [__] man"]);
  });
  it.each(["classic", "bold", "minimal", "highlight"] as const)(
    "makes shorter captions rather than a third line (%s)",
    (style) => {
      const fits = captionFits(style, "fit");
      const cues = texts("extraordinarily counterintuitive entrepreneurship recommendations notwithstanding", { fits });
      for (const c of cues.filter((c) => c.includes(" "))) expect(fits(c)).toBe(true);
      expect(cues.join(" ").split(" ")).toHaveLength(5);
    },
  );
});

describe("renderAss", () => {
  const ass = (title: string) => renderAss([], { style: "classic", title, clipDurationSec: 59.999 });
  it("treats markup typed into a title as plain text", () => {
    const line = ass("{\\an1}C:\\New").split("\n").find((l) => l.startsWith("Dialogue"))!;
    expect(line).not.toMatch(/\{\\an1\}|\\N/);
    expect(line).toMatch(/C:\\\u2060NEW/);
  });
  it.each([
    [59.997, 61, "0:00:59.99,0:01:01.00"], // down, so a caption is never a frame late
    [59.9999999999, 61, "0:01:00.00,0:01:01.00"], // but not for floating-point noise
    [0.29, 2.3, "0:00:00.29,0:00:02.30"],
  ])("writes %ds–%ds as valid times, rounding down", (start, end, expected) => {
    expect(renderAss([{ start, end, text: "x" }], { style: "classic", clipDurationSec: 70 }))
      .toContain(expected);
  });
});
