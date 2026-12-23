import { describe, it, expect } from "vitest";
import { textWidth } from "./fonts";
import { fitText, type FitBox } from "./text-layout";

const TITLE_BOX: FitBox = {
  maxWidth: 960, maxHeight: 500, weight: "bold", fontSize: 64, minFontSize: 36, preferredLines: 3,
};

function expectInside(text: string, box: FitBox) {
  const { lines, fontSize } = fitText(text, box);
  for (const l of lines) expect(textWidth(l, fontSize, box.weight)).toBeLessThanOrEqual(box.maxWidth);
  expect(lines.length * fontSize).toBeLessThanOrEqual(box.maxHeight);
  return { lines, fontSize };
}

describe("textWidth", () => {
  it("knows that letters differ in width, unlike counting characters", () => {
    expect(textWidth("MMMMM", 64, "bold")).toBeGreaterThan(2 * textWidth("iiiii", 64, "bold"));
  });
  it("matches what libass draws (measured from a rendered frame)", () => {
    expect(textWidth("THE BIGGEST MISTAKE", 64, "bold")).toBeCloseTo(702, -1);
  });
  it("assumes full width for characters missing from the font", () => {
    expect(textWidth("日本", 50, "bold")).toBe(100);
  });
});

describe("fitText", () => {
  it("leaves a short title on one line at full size", () => {
    expect(fitText("MY HOOK", TITLE_BOX)).toEqual({ lines: ["MY HOOK"], fontSize: 64 });
  });

  it("keeps every word of the title that used to run off both edges", () => {
    const title = "HERE'S THE BIGGEST MISTAKE MOST BEGINNERS MAKE WHEN THEY START OUT";
    const { lines, fontSize } = expectInside(title, TITLE_BOX);
    expect(lines.join(" ")).toBe(title);
    expect(lines.length).toBe(3);
    expect(fontSize).toBeGreaterThanOrEqual(54);
  });

  it.each([
    ["200 characters, the editor's limit", "WIDE WORDS MAKE LONG TITLES ".repeat(8).slice(0, 200).trim()],
    ["200 of the widest letter", Array(40).fill("WWWW").join(" ")],
    ["accents and Cyrillic", "ÜBER ALLE MASSEN ПРИВЕТ МИР ΑΘΗΝΑ ÉCLAIR À LA CARTE POUR TOUJOURS"],
    ["emoji", "THIS CHANGED EVERYTHING 🚀🔥 AND NOBODY NOTICED 😱 UNTIL NOW"],
  ])("fits without losing words: %s", (_name, title) => {
    expect(expectInside(title, TITLE_BOX).lines.join(" ")).toBe(title);
  });

  it("breaks a word that is wider than the frame rather than clipping it", () => {
    const { lines } = expectInside("X".repeat(80), TITLE_BOX);
    expect(lines.join("")).toBe("X".repeat(80));
  });

  it("shortens with an ellipsis only when the box truly can't hold the text", () => {
    const { lines } = expectInside("FAR TOO MUCH TEXT ".repeat(20), { ...TITLE_BOX, maxHeight: 80 });
    expect(lines.at(-1)).toMatch(/…$/);
  });

  it("balances lines so none is left with a single stray word", () => {
    const box = { ...TITLE_BOX, fontSize: 74, maxWidth: 840, preferredLines: 2 };
    const { lines, fontSize } = fitText("make when they actually start", box);
    const widths = lines.map((l) => textWidth(l, fontSize, "bold"));
    expect(lines.length).toBe(2);
    expect(Math.min(...widths) / Math.max(...widths)).toBeGreaterThan(0.5);
  });

  it("handles empty text", () => {
    expect(fitText("   ", TITLE_BOX).lines).toEqual([]);
  });
});
