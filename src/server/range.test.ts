import { describe, it, expect } from "vitest";
import { parseRange } from "./range";

describe("parseRange (10-byte file)", () => {
  it.each([
    ["bytes=0-3", { start: 0, end: 3 }],
    ["bytes=4-", { start: 4, end: 9 }],
    ["bytes=-3", { start: 7, end: 9 }], // used to return bytes 0-3
    ["bytes=-50", { start: 0, end: 9 }],
    ["bytes=5-999", { start: 5, end: 9 }], // used to claim 5-999/10
    ["bytes=9-9", { start: 9, end: 9 }],
    ["bytes=10-", "unsatisfiable"],
    ["bytes=-0", "unsatisfiable"],
    [null, null],
    ["bytes=-", null],
    ["bytes=5-2", null],
    ["bytes=0-1,4-5", null],
    ["items=0-3", null],
  ])("%s", (header, expected) => {
    expect(parseRange(header, 10)).toEqual(expected);
  });
});
