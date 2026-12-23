import { describe, it, expect } from "vitest";
import type { Transcript, TranscriptWord } from "@/types";
import {
  buildSentences, endingScore, interestScore, refineBoundaries, type RefineInput,
} from "./narrative";

/** Lines of speech; each entry is [text, pause after it]. 0.3s per word. */
function speech(lines: [string, number?][]): Transcript {
  const words: TranscriptWord[] = [];
  let t = 0;
  for (const [text, pause = 0.4] of lines) {
    for (const w of text.split(" ")) {
      words.push({ text: w, start: +t.toFixed(3), end: +(t + 0.28).toFixed(3) });
      t += 0.3;
    }
    t += pause;
  }
  return { text: "", durationSec: t, segments: [{ text: "", start: 0, end: t, words }] };
}

/** 40 near-identical 3s sentences: nothing but the resolution favours any ending. */
const EVEN = speech(Array.from({ length: 40 }, (_, i) => [`Item ${i} was moved over to the other side.`, 0.3]));

const refine = (t: Transcript, o: Partial<RefineInput>) =>
  refineBoundaries({
    sentences: buildSentences(t),
    roughStart: 0, peakStart: 0, peakEnd: 1, minSeconds: 10, maxSeconds: 30,
    durationSec: t.durationSec, ...o,
  });

describe("resolutionEnd", () => {
  it("moves the end of the clip (it used to be ignored)", () => {
    const ends = [12, 18, 24, 29].map((r) => refine(EVEN, { resolutionEnd: r })!.end);
    expect(new Set(ends).size).toBe(4);
    ends.forEach((end, i) => expect(Math.abs(end - [12, 18, 24, 29][i]!)).toBeLessThan(2.5));
  });

  it("brings the start forward when the whole idea is longer than the maximum", () => {
    // Idea 20s-65s, peak at 50s: 45s won't fit, but the payoff must survive.
    const c = refine(EVEN, { roughStart: 20, peakStart: 50, peakEnd: 52, resolutionEnd: 65 })!;
    expect(c.start).toBeGreaterThan(30);
    expect(c.start).toBeLessThanOrEqual(50);
    expect(Math.abs(c.end - 65)).toBeLessThan(3);
    expect(c.end - c.start).toBeLessThanOrEqual(30);
  });

  it("still finishes the sentence when the time lands in the middle of one", () => {
    const sentences = buildSentences(EVEN);
    const c = refine(EVEN, { resolutionEnd: sentences[6]!.start + 1 })!;
    expect(sentences.some((s) => Math.abs(s.end - c.end) < 0.6)).toBe(true);
  });

  it("does not stop before the payoff for a slightly neater ending", () => {
    const t = speech([
      ["So I finally opened the box my grandfather had left for me.", 0.3],
      ["Everybody in the family had a theory about it, and that's why we waited.", 1.2],
      ["Inside there was a single key and a note", 0.3],
      ["and the note said try the shed", 0.7],
      ["Then we talked about dinner for a while.", 0.3],
      ["It was a nice evening overall, I suppose.", 0.3],
    ]);
    const note = buildSentences(t).find((s) => s.text.includes("shed"))!;
    const c = refine(t, { peakStart: 9, peakEnd: 11, resolutionEnd: note.end, minSeconds: 5 })!;
    expect(c.end).toBeGreaterThanOrEqual(note.end);
    expect(c.end).toBeLessThan(note.end + 1);
  });

  it("falls back to the best natural ending when none is given", () => {
    const c = refine(EVEN, {})!;
    expect(c.end - c.start).toBeGreaterThanOrEqual(10);
  });
});

describe("duration limits", () => {
  it("caps a single run-on far longer than the maximum (used to give 60s)", () => {
    const runOn = speech([[Array(200).fill("word").join(" "), 0]]);
    const c = refine(runOn, { peakStart: 5, peakEnd: 55, resolutionEnd: 58 })!;
    expect(c.end - c.start).toBeLessThanOrEqual(30);
  });

  it("reaches back for enough material when the peak is at the very end", () => {
    const end = EVEN.durationSec;
    const c = refine(EVEN, { roughStart: end - 2, peakStart: end - 2, peakEnd: end - 1 })!;
    expect(c.end - c.start).toBeGreaterThanOrEqual(10);
    expect(c.end).toBeLessThanOrEqual(end + 0.011);
  });

  it("extends into silence when there are too few words", () => {
    const t = { ...speech([["Wow that is unbelievable.", 0]]), durationSec: 60 };
    const c = refine(t, {})!;
    expect(c.end - c.start).toBeCloseTo(10, 1);
  });

  it("offers nothing from a video shorter than the minimum", () => {
    expect(refine(speech([["Too short to be a clip.", 0]]), {})).toBeNull();
  });

  it("holds for any timestamps, in thousands of random transcripts", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let clips = 0;
    for (let run = 0; run < 3000; run++) {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 25) }, (): [string, number] => [
        Array.from({ length: 1 + Math.floor(rnd() ** 3 * 120) }, () => (rnd() < 0.05 ? "and" : "word")).join(" ") +
          (rnd() < 0.5 ? "." : ""),
        rnd() < 0.05 ? 25 : rnd() * 1.5,
      ]);
      const t = speech(lines);
      const min = 3 + Math.floor(rnd() * 20);
      const max = min + 1 + Math.floor(rnd() * 40);
      const at = () => rnd() * t.durationSec;
      const peakStart = at();
      const c = refine(t, {
        minSeconds: min, maxSeconds: max, peakStart, peakEnd: peakStart + rnd() * 40,
        roughStart: at(), resolutionEnd: rnd() < 0.2 ? undefined : at() * 1.5,
      });
      if (t.durationSec < min) {
        expect(c).toBeNull();
        continue;
      }
      clips++;
      const len = c!.end - c!.start;
      expect(len).toBeGreaterThanOrEqual(min - 0.011);
      expect(len).toBeLessThanOrEqual(max + 1e-6);
      expect(c!.start).toBeGreaterThanOrEqual(0);
      expect(c!.end).toBeLessThanOrEqual(t.durationSec + 0.011);
      expect(c!.start).toBeLessThanOrEqual(peakStart + 0.01);
    }
    expect(clips).toBeGreaterThan(2000);
  });
});

describe("clean cuts", () => {
  it("never includes part of a neighbouring word in the padding", () => {
    const t = speech(Array.from({ length: 12 }, () => ["These sentences follow each other without any pause at all.", 0.02]));
    const words = t.segments[0]!.words!;
    const c = refine(t, { roughStart: 9, peakStart: 9, peakEnd: 10 })!;
    for (const w of words) {
      const cut = (edge: number) => edge > w.start + 0.01 && edge < w.end - 0.01;
      expect(cut(c.start) || cut(c.end), `cuts through "${w.text}" at ${w.start}`).toBe(false);
    }
  });

  it("holds for the laugh after a punchline", () => {
    const words = speech([
      ["My dentist told me I need a crown and I said finally.", 0.2],
      ["Somebody who understands who I really am as a person.", 2.6],
      ["Anyway the parking there is terrible.", 0.4],
    ]).segments[0]!.words!;
    const punch = words.findIndex((w) => w.text === "person.");
    words.splice(punch + 1, 0, { text: "[Laughter]", start: words[punch]!.end + 0.1, end: words[punch]!.end + 1.8 });
    const t: Transcript = { text: "", durationSec: 30, segments: [{ text: "", start: 0, end: 30, words }] };
    const c = refine(t, { peakStart: 3, peakEnd: 6, minSeconds: 5 })!;
    expect(c.end).toBeGreaterThanOrEqual(words[punch]!.end + 1.8);
    expect(buildSentences(t).map((s) => s.text).join(" ")).not.toContain("[Laughter]");
  });
});

describe("sentences in unpunctuated captions", () => {
  it("splits a long run at its longest pause, not after a fixed 42 words", () => {
    const first = Array(30).fill("alpha").join(" ");
    const second = Array(30).fill("beta").join(" ");
    const s = buildSentences(speech([[first, 0.45], [second, 0]]));
    expect(s.some((x) => x.text.includes("alpha beta"))).toBe(false);
  });
  it("starts a new sentence when the speaker changes", () => {
    const s = buildSentences(speech([["are you sure about that", 0.05], [">> completely sure", 0.05]]));
    expect(s.map((x) => x.text)).toEqual(["are you sure about that", "completely sure"]);
  });
});

describe("sentences in punctuated captions", () => {
  it("are not broken by a dash in the middle", () => {
    const s = buildSentences(speech([["We paid for new jobs -- investments in our kids.", 0.4]]));
    expect(s).toHaveLength(1);
  });
});

describe("keyword signals match whole words", () => {
  const one = (a: string, b = "It was a quiet day.") => buildSentences(speech([[a], [b]]));
  it('"know" and "snow" are not the topic change "now"', () => {
    const base = endingScore(one("We finished the job."), 0);
    expect(endingScore(one("We finished the job.", "You know the snow was deep."), 0)).toBe(base);
    expect(endingScore(one("We finished the job.", "Now the next topic is tax."), 0)).toBe(base + 10);
  });
  it('"showed", "almost" and "database" are not hooks', () => {
    expect(interestScore(one("She almost showed him the database again today."), 0)).toBe(4);
  });
});
