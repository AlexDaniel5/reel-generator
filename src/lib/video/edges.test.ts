import { describe, expect, it } from "vitest";
import { MAX_MOVE_SEC, noteOnEdges, settleEdges } from "./edges";

/** "word@start-end", in seconds. */
const say = (text: string) =>
  text.split(" ").map((part) => {
    const [, word, start, end] = /^(.+)@([\d.]+)-([\d.]+)$/.exec(part)!;
    return { text: word!, start: Number(start), end: Number(end) };
  });

describe("cutting a clip between words", () => {
  const words = say(
    "Before@8.0-8.4 that.@8.45-8.9 Especially@10.0-10.6 if@10.65-10.8 it's@10.85-11.1 early,@11.1-11.6 " +
      "and@17.3-17.4 most@17.45-17.95 people@18.0-18.4 were@18.45-18.6 leaving.@18.65-19.2 Next@20.5-20.9 one.@21-21.4",
  );

  it("lets the last word finish, but not the next one begin", () => {
    const { end } = settleEdges(words, { start: 9.5, end: 18.1 }, 60);
    expect(end).toBeGreaterThanOrEqual(18.4);
    expect(end).toBeLessThan(18.45);
  });

  it("lets a word die away if nothing follows", () => {
    expect(settleEdges(words, { start: 9.5, end: 19.2 }, 60).end).toBeCloseTo(19.4);
  });

  it("leaves a cut in a silence where it is", () => {
    const clip = { start: 9.5, end: 20 };
    expect(settleEdges(words, clip, 60)).toEqual(clip);
  });

  it("doesn't end with the first bit of another sentence", () => {
    const { end } = settleEdges(words, { start: 9.5, end: 20.6 }, 60);
    expect(end).toBeCloseTo(20.47);
  });

  it("starts with a whole word", () => {
    expect(settleEdges(words, { start: 10.2, end: 20 }, 60).start).toBeCloseTo(9.94);
    // Its very beginning is easily lost as well.
    expect(settleEdges(words, { start: 10.02, end: 20 }, 60).start).toBeCloseTo(9.94);
  });

  it("doesn't start with the last bit of what was said before", () => {
    expect(settleEdges(words, { start: 8.8, end: 20 }, 60).start).toBeCloseTo(8.9);
  });

  it("never moves an edge far, nor past the end of the video", () => {
    const long = say("Goooal!@10-16");
    expect(settleEdges(long, { start: 5, end: 11 }, 60).end).toBeCloseTo(11 + MAX_MOVE_SEC);
    expect(settleEdges(words, { start: 9.5, end: 18.1 }, 18.2).end).toBeCloseTo(18.2);
  });

  it("does nothing without words", () => {
    const clip = { start: 3, end: 9 };
    expect(settleEdges([], clip, 60)).toEqual(clip);
    expect(settleEdges(say("[Music]@2-10"), clip, 60)).toEqual(clip);
  });

  it("mentions what can be noticed, and nothing else", () => {
    expect(noteOnEdges({ start: 5, end: 9 }, { start: 5, end: 9.42 })).toBe(
      "Ends 0.4 s later, so the last word is whole.",
    );
    expect(noteOnEdges({ start: 5, end: 9 }, { start: 4.94, end: 9.2 })).toBeNull();
  });
});
