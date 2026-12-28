import { describe, expect, it } from "vitest";
import type { TranscriptWord } from "@/types";
import { inOrder, wordsFromTokens } from "./local-provider";
import { respellNames } from "./names";
import { soundKey } from "./sound-alike";
import { isFiller, tokenize } from "./tokens";
import { correctedByUploaded } from "./uploaded";
import { wordlessVoice } from "./voice";
import { parseVttToTranscript } from "./vtt";

const text = (words: TranscriptWord[]) => words.map((w) => w.text).join(" ");
/** "word" or "word:0.4" (how sure), one every 0.3 s. */
const heard = (line: string, from = 0): TranscriptWord[] =>
  line.split(" ").map((w, i) => {
    const [word, sure] = w.split(":");
    const start = +(from + i * 0.3).toFixed(3);
    return { text: word!, start, end: +(start + 0.25).toFixed(3), confidence: Number(sure ?? 0.99) };
  });
const track = (...cues: [from: number, to: number, line: string][]) => {
  const t = (s: number) => new Date(s * 1000).toISOString().slice(11, 23);
  const vtt = cues.map(([a, b, line]) => `${t(a)} --> ${t(b)}\n${line}\n`).join("\n");
  const transcript = parseVttToTranscript(`WEBVTT\n\n${vtt}`, 0);
  expect(transcript.source).toBe("uploaded");
  return transcript.segments.flatMap((s) => s.words!);
};
const spokenAllThrough = (words: TranscriptWord[]) => [{ start: words[0]!.start, end: words.at(-1)!.end }];

/*
 * "Talking Fast With a Record-Setting Speed Talker", 0:54 to 1:01: Hamlet at ten
 * words a second, several takes on top of each other. This is what the recognizer
 * makes of it, and what the publisher's subtitles say. That the second take begins at
 * 56.56 s and its "question" ends at 57.65 s was measured: it is the recording that
 * opens the video, found again by matching the sound.
 */
describe("dialogue too fast for the recognizer", () => {
  const raw = (
    [
      ["And", 53.72, 53.88, 1], ["I", 53.88, 53.96, 1], ["did", 53.96, 54.12, 1], ["that", 54.12, 54.28, 1],
      ["with", 54.28, 54.44, 1], ["the", 54.44, 54.52, 1], ["Hamlet", 54.52, 55, 1], ["soliloquy.", 55.08, 55.64, 0.999],
      ["To", 55.8, 55.96, 0.961], ["be", 55.96, 56.04, 0.986], ["or", 56.04, 56.12, 0.93], ["not", 56.2, 56.28, 1],
      ["to", 56.28, 56.36, 1], ["be", 56.36, 56.44, 1], ["that", 56.44, 56.52, 0.998],
      ["to", 57.08, 57.16, 0.943], ["be", 57.16, 57.24, 1], ["that", 57.24, 57.32, 1],
      ["as", 57.32, 57.4, 0.295], ["a", 57.4, 57.48, 0.197], ["function.", 59.88, 60.12, 0.361],
      ["Years", 60.36, 60.68, 0.995], ["later,", 60.68, 60.92, 1], ["I'm", 61, 61.24, 1],
    ] as const
  ).map(([word, start, end, confidence]) => ({ text: word, start, end, confidence }));
  const subtitles = track(
    [53.789, 55.992, "And I did that with the Hamlet soliloquy."],
    [55.992, 56.825, "To be or, or not to be,\nthat is the question."],
    [56.825, 57.709, "To be or, or not to be,\nthat is the question."],
    [57.709, 60.392, "(overlapping speech)"],
    [60.392, 63.146, "Years later, I'm at this\nparty, fancy California,"],
  );
  const range = { start: 53.72, end: 61.24 };
  const voice = [{ start: 52.6, end: 64 }];
  const fixed = correctedByUploaded(raw, subtitles, range, voice);

  it("says what was said", () => {
    expect(text(fixed)).toBe(
      "And I did that with the Hamlet soliloquy. To be or not to be that\u2026 " +
        "To be or, or not to be that is the question. Years later, I'm",
    );
  });
  it("keeps every word on the sound", () => {
    const second = fixed.filter((w) => w.text === "To")[1]!;
    expect(Math.abs(second.start - 56.56)).toBeLessThan(0.1);
    expect(Math.abs(fixed.find((w) => w.text === "question.")!.end - 57.65)).toBeLessThan(0.1);
    // Words the two agree on are where they were heard, to the millisecond.
    for (const w of raw.slice(0, 14)) expect(fixed).toContainEqual(w);
    fixed.forEach((w, i) => {
      expect(w.end).toBeGreaterThan(w.start);
      if (i > 0) expect(w.start).toBeGreaterThanOrEqual(fixed[i - 1]!.end - 0.001);
    });
  });
  it("reports the seconds in which nobody can make out the words, instead of guessing", () => {
    expect(text(fixed)).not.toMatch(/overlapping|function/);
    expect(wordlessVoice(fixed, voice, range)).toEqual([{ start: 57.709, end: 60.36 }]);
  });
  it("gives words that got the same moment each their own, in order", () => {
    const tokens = { tokens: [" or", " not", " to", " be"], timestamps: [1, 1, 1, 1.24], durations: [0, 0, 0, 0.08] };
    const words = inOrder(wordsFromTokens(tokens));
    words.forEach((w, i) => {
      expect(w.end).toBeGreaterThan(w.start);
      if (i > 0) expect(w.start).toBeGreaterThanOrEqual(words[i - 1]!.end);
    });
  });
});

describe("a subtitle track somebody made", () => {
  const line = "We talked about it for an hour and then went home again";
  const said = (words: TranscriptWord[], subtitle: string, shift = 0) =>
    text(
      correctedByUploaded(
        words,
        track([Math.max(0, shift), words.at(-1)!.end + shift, subtitle]),
        { start: 0, end: words.at(-1)!.end },
        spokenAllThrough(words),
      ),
    );

  it("spells names, however sure the recognizer was of its own", () => {
    expect(said(heard("I also played Javar:0.98 and Duckwing:0.87 for them on the show"), "I also played Jafar and Darkwing for them on the show"))
      .toBe("I also played Jafar and Darkwing for them on the show");
    expect(said(heard("What was that? How old is John Ham? He is 59 now"), "What was that? How old is Jon hamm? He is 59 now"))
      .toBe("What was that? How old is Jon Hamm? He is 59 now");
  });
  it("doesn't overrule what was clearly heard", () => {
    // Subtitles are often reworded.
    expect(said(heard(line), "We talked about it for an hour, then drove home again")).toContain("and then went home");
  });
  it("is ignored if it is for something else, late, or a machine's", () => {
    const words = heard("We talked about Javar:0.4 for an hour and then went home again");
    const right = "We talked about Jafar for an hour and then went home again";
    expect(said(words, right)).toContain("Jafar");
    expect(said(words, "Nothing in this subtitle has anything to do with the video at all")).toContain("Javar");
    expect(said(words, right, 8)).toContain("Javar");
    const auto = "WEBVTT\n\n00:00.000 --> 00:02.000\nwe<00:00:00.300><c> talked</c>\n";
    expect(parseVttToTranscript(auto, 0).source).toBe("auto");
  });
  it("puts back missing words only where somebody speaks", () => {
    const words = [...heard("We talked about it for an"), ...heard("and then went home again today", 4)];
    const cues = track([0, 5.8, "We talked about it for an entire long hour and then went home again today"]);
    const go = (voice: { start: number; end: number }[]) =>
      correctedByUploaded(words, cues, { start: 0, end: 6 }, voice);
    expect(text(go([{ start: 0, end: 6 }]))).toContain("for an entire long hour and then");
    expect(text(go([{ start: 0, end: 1.8 }, { start: 4, end: 6 }]))).toBe(text(words));
  });
  it("puts back a whole subtitle that was missed, at its own time", () => {
    // An old commercial is played: neither the recognizer nor the voice detector notices.
    const words = [...heard("the first commercial I did was the Federal Express commercial"), ...heard("It is to this day the most famous one there ever was on television", 8)];
    const cues = track(
      [0, 3, "the first commercial I did was the Federal Express commercial"],
      [3.4, 5.4, "I need to be in New York on Monday,"],
      [5.4, 7.6, "LA on Tuesday, New York on Wednesday."],
      [8, 12.2, "It is to this day the most famous one there ever was on television"],
    );
    const fixed = correctedByUploaded(words, cues, { start: 0, end: 12.2 }, [{ start: 0, end: 3 }, { start: 8, end: 12.2 }]);
    expect(text(fixed)).toContain("commercial I need to be in New York on Monday, LA on Tuesday, New York on Wednesday. It is");
    expect(fixed.find((w) => w.text === "need")!.start).toBeGreaterThanOrEqual(3.4);
    expect(fixed.find((w) => w.text === "LA")!.start).toBe(5.4);
  });
  it("in capitals takes its capitals from what was heard", () => {
    expect(said(heard("Then I saw Hers:0.6 and Snyders:0.9 pretzels on the table there"), "THEN I SAW HERR'S AND SNYDER'S PRETZELS ON THE TABLE THERE"))
      .toBe("Then I saw Herr's and Snyder's pretzels on the table there");
  });
  it("describes sounds in brackets, which nobody says", () => {
    expect(tokenize("(tape rewinding) Don it's [music playing] back")).toEqual(["(tape rewinding)", "Don", "it's", "[music playing]", "back"]);
  });
});

describe("names in the title and description", () => {
  const spelled = (line: string, about: string) => text(respellNames(heard(line), about));

  it("correct a name that sounds the same", () => {
    expect(spelled("so how old is John Ham?", "Jon Hamm plays Think Fast")).toBe("so how old is Jon Hamm?");
    expect(spelled("I met John Moskitta Jr. there", "Fast talker John Moschitta Jr. talks")).toBe("I met John Moschitta Jr. there");
    expect(spelled("that is Will Farrell's idea", "with Will Ferrell")).toBe("that is Will Ferrell's idea");
    expect(spelled("a letter from Katherine again", "Catherine Tate live")).toBe("a letter from Catherine again");
  });
  it("leave everything else alone", () => {
    for (const [line, about] of [
      ["then Mark Twain wrote it", "Marc Smith explains"], // somebody else
      ["here is Tim Cook now", "Tom Cook"], // similar isn't the same
      ["my friend John said so", "Jon Bellion live"], // too short to mean him
      ["Whether you like it or not", "The Weather Report"], // no name
      ["how feral they will be", "Will Ferrell"],
      ["met Sara Connor today", "Sarah Connor and Sara Connor"], // it is written both ways
      ["met Will Farrell today", ""],
    ] as const) {
      expect(spelled(line, about)).toBe(line);
    }
  });
  it("sound the same only if they do", () => {
    for (const [a, b] of [["Jon", "John"], ["Hamm", "Ham"], ["Sara", "Sarah"], ["Philip", "Phillip"], ["Anne", "Ann"]]) {
      expect(soundKey(a!), `${a} ${b}`).toBe(soundKey(b!));
    }
    for (const [a, b] of [["Tim", "Tom"], ["Jafar", "Javar"], ["Don", "Dan"], ["Chan", "Shan"]]) {
      expect(soundKey(a!), `${a} ${b}`).not.toBe(soundKey(b!));
    }
  });
});

describe("what counts as speech without words", () => {
  const range = { start: 0, end: 10 };
  it("is somebody talking for a while, not a breath, a pause or music", () => {
    const words = [{ start: 0, end: 2 }, { start: 6, end: 10 }];
    expect(wordlessVoice(words, [{ start: 0, end: 10 }], range)).toEqual([{ start: 2, end: 6 }]);
    expect(wordlessVoice(words, [{ start: 0, end: 2.6 }, { start: 5.8, end: 10 }], range)).toEqual([]);
    expect(wordlessVoice(words, [], range)).toEqual([]);
  });
  it("tells thinking sounds from words", () => {
    for (const w of ["Uh", "um,", "uhh...", "wh-", "b"]) expect(isFiller(w), w).toBe(true);
    for (const w of ["a", "I", "uh-huh", "umbrella", "X", "well-", "her"]) expect(isFiller(w), w).toBe(false);
  });
});
