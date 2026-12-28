import { describe, expect, it } from "vitest";
import { shareOut } from "@/components/WordsEditor";
import { buildCaptionCues } from "@/lib/video/caption-cues";
import type { Transcript, TranscriptWord } from "@/types";
import { doubtsAbout, fastSpeech } from "./doubts";
import { applyFixes, fixesFor, readFixes, storeFixes, withFixes } from "./fixes";
import { reviewWords, toCheck } from "./review";
import { withSpeakers } from "./speakers";

/** Words of 0.3 s each, one every `every` seconds. */
const say = (text: string, from = 0, every = 0.4): TranscriptWord[] =>
  text.split(" ").map((word, i) => ({
    text: word,
    start: +(from + i * every).toFixed(3),
    end: +(from + i * every + Math.min(0.3, every)).toFixed(3),
    confidence: 0.95,
  }));
const texts = (words: TranscriptWord[]) => words.map((w) => w.text).join(" ");
const transcript = (words: TranscriptWord[], more: Partial<Transcript> = {}): Transcript => ({
  text: texts(words),
  durationSec: 60,
  source: "speech",
  segments: [{ text: texts(words), start: words[0]!.start, end: words.at(-1)!.end, words }],
  ...more,
});

describe("telling which words to doubt", () => {
  it("doubts what was heard differently the second time, as a whole", () => {
    const { doubts, missed } = doubtsAbout(say("How old is Jon Hamm now?"), say("How old is John Ham now?"));
    expect(doubts.map((d) => d?.why ?? null)).toEqual([null, null, null, "heard differently", "heard differently", null]);
    expect(doubts[3]).toEqual({ why: "heard differently", instead: "John Ham", group: 3 });
    expect(doubts[4]!.group).toBe(3);
    expect(missed).toEqual([]);
  });

  it("doesn't mind another spelling, punctuation or case", () => {
    const { doubts } = doubtsAbout(say("Okay, it's gonna work everyday"), [
      ...say("ok it’s going to work"),
      ...say("every day", 1.6, 0.2),
    ]);
    expect(doubts.filter(Boolean)).toEqual([]);
  });

  it("doubts what the recognizer was unsure of, and where two people speak", () => {
    const words = say("one two three");
    words[0]!.confidence = 0.4;
    words[2]!.together = true;
    expect(doubtsAbout(words, null).doubts.map((d) => d?.why)).toEqual(["unsure", undefined, "two at once"]);
  });

  it("mentions words that were only heard the second time", () => {
    const words = [...say("this is"), ...say("strange", 1.6)];
    const { doubts, missed } = doubtsAbout(words, [...say("this is really strange")].map((w, i) => (i === 3 ? { ...w, start: 1.6 } : w)));
    expect(doubts.filter(Boolean)).toEqual([]);
    expect(missed).toMatchObject([{ instead: "really" }]);
  });

  it("finds where somebody speaks very fast", () => {
    const words = [...say("a slow start to it all then here"), ...say("now it goes very much faster than it did before", 10, 0.14)];
    const fast = fastSpeech(words);
    expect(fast).toHaveLength(1);
    expect(fast[0]!.start).toBeCloseTo(10);
  });
});

describe("correcting words by hand", () => {
  const words = say("no no no I said Pares");

  it("changes one word and none of its times", () => {
    const fixed = applyFixes(words, [{ start: 2, heard: "Pares", text: "Paris" }]);
    expect(texts(fixed)).toBe("no no no I said Paris");
    expect(fixed.map((w) => [w.start, w.end])).toEqual(words.map((w) => [w.start, w.end]));
    expect(fixed[5]!.confidence).toBeUndefined();
  });

  it("means one of several equal words, and only that one", () => {
    const quick = say("no no no", 0, 0.15);
    expect(texts(applyFixes(quick, [{ start: 0.15, heard: "no", text: "so" }]))).toBe("no so no");
    expect(fixesFor(quick, [{ start: 0.15, heard: "no", text: "so" }]).filter(Boolean)).toHaveLength(1);
  });

  it("puts several words in the time of one, and takes one away", () => {
    const fixed = applyFixes(words, [
      { start: 1.6, heard: "said", text: "told you" },
      { start: 0, heard: "no", text: "" },
    ]);
    expect(texts(fixed)).toBe("no no I told you Pares");
    const [told, you] = fixed.slice(3, 5);
    expect([told!.start, you!.end]).toEqual([1.6, 1.9]);
    expect(told!.end).toBe(you!.start);
  });

  it("finds its word again after listening anew, and does nothing if it is gone", () => {
    const fix = { start: 2, heard: "Pares", text: "Paris" };
    expect(texts(applyFixes(words.map((w) => ({ ...w, start: w.start + 0.12 })), [fix]))).toContain("Paris");
    expect(texts(applyFixes(say("no no no I said Perez"), [fix]))).toBe("no no no I said Perez");
  });

  it("adds words where none were heard, unless there are some by now", () => {
    const fix = { start: 5, end: 6, heard: "", text: "we were here" };
    const added = applyFixes(words, [fix]);
    expect(texts(added.slice(-3))).toBe("we were here");
    expect(added.at(-1)!.end).toBeCloseTo(6);
    expect(applyFixes([...words, ...say("you were there", 5)], [fix])).toHaveLength(9);
  });

  it("shows whatever was typed, even if it looks like a description of sounds", () => {
    const fixed = withFixes(transcript(words), [{ start: 2, heard: "Pares", text: "[Paris]" }]);
    expect(buildCaptionCues(fixed, 0, 10).map((c) => c.text).join(" ")).toContain("[Paris]");
  });

  it("is stored tidily, or not at all", () => {
    expect(storeFixes([])).toBeNull();
    expect(storeFixes([{ start: 5, end: 6, heard: "", text: "  " }])).toBeNull();
    const fixes = [{ start: 2, heard: "Pares", text: "  Paris  France " }];
    expect(readFixes(storeFixes(fixes))).toEqual([{ start: 2, heard: "Pares", text: "Paris France" }]);
    expect(readFixes("{broken")).toEqual([]);
  });
});

describe("a clip's words for somebody to check", () => {
  const words = say("um How old is Jon Hamm now? Next");
  const clip = { start: 0, end: 2.7 };

  it("lists what the captions show, with what was said about it", () => {
    const fixes = [{ start: 1.6, heard: "Jon", text: "John" }];
    const review = reviewWords(transcript(words), say("um How old is John Ham now? Next"), fixes, clip);
    expect(review.words.map((w) => w.heard).join(" ")).toBe("How old is Jon Hamm now?");
    expect(review.words[3]).toMatchObject({ heard: "Jon", text: "John", checked: true });
    expect(toCheck(review)).toBe(1);
  });

  it("points out a voice without words, and what somebody typed for it", () => {
    const long = { start: 0, end: 12 };
    const heard = transcript(words, { voice: [{ start: 0, end: 3 }, { start: 6, end: 9 }] });
    expect(reviewWords(heard, null, [], long).gaps).toEqual([{ start: 6, end: 9, instead: "", text: "" }]);
    const typed = reviewWords(heard, null, [{ start: 6, end: 9, heard: "", text: "hello there" }], long);
    expect(typed.gaps[0]!.text).toBe("hello there");
  });

  it("divides another phrase among the words it replaces", () => {
    expect(shareOut(["John", "Ham"], 2)).toEqual(["John", "Ham"]);
    expect(shareOut(["a", "b", "c"], 2).join(" ").split(" ")).toEqual(["a", "b", "c"]);
    expect(shareOut(["meal"], 3).filter(Boolean)).toEqual(["meal"]);
    expect(shareOut([], 2)).toEqual(["", ""]);
  });
});

describe("telling speakers apart", () => {
  const words = say("Why is it hot? Yellow. What is it? Plastic.");
  const turns = [
    { start: 0, end: 1.5, speaker: 0 },
    { start: 1.45, end: 2.0, speaker: 1 },
    { start: 2.0, end: 3.1, speaker: 0 },
    { start: 3.15, end: 3.6, speaker: 1 },
  ];
  const who = (list: TranscriptWord[]) => list.map((w) => w.speaker).join("");

  it("gives each speaker their own captions", () => {
    const told = withSpeakers(words, turns);
    expect(who(told)).toBe("000010001");
    const captions = buildCaptionCues(transcript(told), 0, 10).map((c) => c.text);
    expect(captions).toEqual(["Why is it hot?", "Yellow.", "What is it?", "Plastic."]);
  });

  it("changes speakers at the end of a sentence, though the voice seems to a little off", () => {
    const early = [{ start: 0, end: 1.15, speaker: 0 }, { start: 1.15, end: 2, speaker: 1 }, ...turns.slice(2)];
    expect(who(withSpeakers(words, early))).toBe("000010001");
  });

  it("doesn't believe in somebody who says one word in the middle of a sentence", () => {
    const line = say("we went all the way to the coast");
    expect(who(withSpeakers(line, [{ start: 0, end: 5, speaker: 0 }, { start: 1.2, end: 1.5, speaker: 1 }]))).toBe("00000000");
  });

  it("marks words that two people say at once", () => {
    const both = withSpeakers(words, [...turns, { start: 2.0, end: 2.75, speaker: 1 }]);
    expect(both.filter((w) => w.together).map((w) => w.text)).toEqual(["What", "is"]);
  });

  it("does nothing when one person speaks", () => {
    expect(withSpeakers(words, [{ start: 0, end: 9, speaker: 0 }])).toBe(words);
    expect(withSpeakers(words, undefined)).toBe(words);
  });
});
