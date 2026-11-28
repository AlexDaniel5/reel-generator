import { describe, it, expect } from "vitest";
import { __test } from "./ocr";

const { parsePercent } = __test;

describe("parsePercent", () => {
  it("reads a plain integer percentage", () => {
    expect(parsePercent("88")).toBe(88);
  });
  it("drops the decimal part Ultimate renders", () => {
    expect(parsePercent("137.4")).toBe(137);
  });
  it("ignores surrounding noise like the % sign", () => {
    expect(parsePercent(" 42% ")).toBe(42);
  });
  it("returns null for illegible / empty input", () => {
    expect(parsePercent("")).toBeNull();
    expect(parsePercent("%")).toBeNull();
  });
  it("rejects out-of-range misreads", () => {
    expect(parsePercent("1234")).toBeNull();
  });
});
