import { describe, it, expect } from "vitest";
import { CAPTION_POSITIONS, CAPTION_STYLES, type CaptionLook, type CaptionStyle } from "@/types";
import { buildCaptionCues, type CaptionCue } from "./caption-cues";
import { normalizeLook, readLook, storeLook } from "./caption-look";
import { captionFits, renderAss, type AssOptions } from "./captions";
import { blurTextPlan, computeFitLayout, cropTextPlan, fitTextPlan, TARGET_WIDTH } from "./framing";

const wide = { durationSec: 60, width: 1280, height: 720, fps: 30 };
const cue = (text: string, start = 1, each = 0.3): CaptionCue => {
  const words = text.split(" ").map((t, i) => ({ text: t, start: start + i * each, end: start + (i + 1) * each }));
  return { text, words, start, end: words[words.length - 1]!.end };
};
const ass = (cues: CaptionCue[], o: Partial<AssOptions> = {}) =>
  renderAss(cues, {
    style: "classic", clipDurationSec: 60, plan: fitTextPlan(computeFitLayout(wide)), band: "light", ...o,
  });
/** The caption's text events: when, where, and which words are in the highlight colour. */
const textEvents = (doc: string) =>
  doc.split("\n").filter((l) => l.startsWith("Dialogue: 2,") && l.includes(",Caption,")).map((l) => {
    const [, start, end] = l.split(",") as [string, string, string];
    const body = l.split(",,").slice(2).join(",,");
    const colors = [...body.matchAll(/\\1c(&H\w+&)[^}]*\}([^{]*)/g)].map((m) => [m[1]!, m[2]!.trim()] as const);
    const y = Number(/\\pos\([\d.]+,([\d.]+)\)/.exec(body)![1]);
    const plain = colors[0]![0];
    return { start, end, y, plain, lit: colors.filter(([c]) => c !== plain).map(([, t]) => t), text: body.replace(/\{[^}]*\}/g, "") };
  });

describe("what a caption looks like", () => {
  it("lights up one word at a time and leaves the others readable", () => {
    const events = textEvents(ass([cue("we won it")]));
    expect(events.map((e) => [e.lit, e.start])).toEqual([
      [["we"], "0:00:01.00"], [["won"], "0:00:01.30"], [["it"], "0:00:01.60"],
    ]);
    for (const e of events) expect(e.text).toBe("we won it");
  });

  it("never moves or resizes the words while the highlight does", () => {
    const events = textEvents(ass([cue("I would absolutely eat that cheeseburger")]));
    const places = new Map<string, Set<number>>();
    for (const e of events) places.set(e.text, (places.get(e.text) ?? new Set()).add(e.y));
    expect(places.size).toBe(2); // two lines
    for (const ys of places.values()) expect(ys.size).toBe(1);
    expect(ass([cue("we won it")])).not.toMatch(/\\fsc[xy]|\\t\(/);
  });

  it("shows plain phrases when asked to, which is how 'minimal' starts out", () => {
    for (const o of [{ style: "minimal" as const }, { look: { mode: "phrase" as const } }]) {
      expect(textEvents(ass([cue("we won it")], o)).map((e) => e.lit)).toEqual([[]]);
    }
    expect(textEvents(ass([cue("we won it")], { style: "minimal", look: { mode: "word" } }))).toHaveLength(3);
  });

  it("puts a box behind the spoken word in 'highlight'", () => {
    const boxes = ass([cue("we won it")], { style: "highlight" }).split("\n").filter((l) => l.startsWith("Dialogue: 1,"));
    expect(boxes).toHaveLength(3);
    const lefts = boxes.map((b) => Number(/\}m (\d+)/.exec(b)![1]));
    expect(lefts).toEqual([...lefts].sort((a, b) => a - b)); // moving right
  });

  it("is dark on a light band, light on a dark one, and outlined over the picture", () => {
    const doc = (band: "light" | "dark", position: "bottom" | "middle" = "bottom") =>
      ass([cue("hi there")], { band, plan: fitTextPlan(computeFitLayout(wide), position) });
    expect(textEvents(doc("light"))[0]!.plain).toBe("&H161616&");
    expect(textEvents(doc("dark"))[0]!.plain).toBe("&HFFFFFF&");
    const over = doc("light", "middle");
    expect(textEvents(over)[0]!.plain).toBe("&HFFFFFF&");
    expect(over).toMatch(/\\bord7/);
    expect(over).toMatch(/Dialogue: 0,.*\\blur/); // the shadow below it
    expect(doc("light")).not.toMatch(/\\blur|\\bord[1-9]/);
  });

  it.each(CAPTION_STYLES.filter((s) => s !== "none").flatMap((s) => CAPTION_POSITIONS.map((p) => [s, p] as const)))(
    "%s fits between the side margins and in its region (%s)",
    (style, position) => {
      const { maxWidth } = fitTextPlan(computeFitLayout(wide), position).caption;
      expect(maxWidth).toBeLessThanOrEqual(TARGET_WIDTH - 240);
      const look: CaptionLook = { position, size: "large" };
      for (const plan of [fitTextPlan(computeFitLayout(wide), position), cropTextPlan(position), blurTextPlan(position)]) {
        for (const e of textEvents(ass([cue("extraordinarily counterintuitive recommendations")], { style, look, plan }))) {
          expect(e.y).toBeGreaterThan(plan.caption.top - 40);
          expect(e.y).toBeLessThan(plan.caption.bottom + 40);
        }
      }
    },
  );

  it("fits fewer words on screen when they are larger", () => {
    const text = "the best cheeseburger in this whole town";
    expect(captionFits("classic", { size: "small" })(text)).toBe(true);
    expect(captionFits("classic", { size: "large" })(text)).toBe(false);
  });
});

describe("the title", () => {
  const title = (text: string, o: Partial<AssOptions> = {}) =>
    ass([], { title: text, clipDurationSec: 59.999, ...o }).split("\n").filter((l) => /^Dialogue: 2,.*,Title,/.test(l));
  it("treats markup typed into it as plain text", () => {
    const [line] = title("{\\an1}C:\\New");
    expect(line).not.toMatch(/\{\\an1\}|\\N/);
    expect(line).toMatch(/C:\\\u2060New/);
  });
  it("stays up over a band but makes way over a full-frame video", () => {
    expect(title("My hook")[0]).toContain("0:00:59.99");
    expect(title("My hook", { plan: cropTextPlan("bottom"), band: null })[0]).toContain("0:00:04.00");
  });
  it("is left out of a layout that has no place for it", () => {
    expect(title("My hook", { plan: blurTextPlan("bottom"), band: null })).toEqual([]);
  });
});

describe("subtitle times", () => {
  it.each([
    [59.997, 61, "0:00:59.99,0:01:01.00"], // down, so a caption is never a frame late
    [59.9999999999, 61, "0:01:00.00,0:01:01.00"], // but not for floating-point noise
    [0.29, 2.3, "0:00:00.29,0:00:02.30"],
  ])("writes %ds-%ds as valid times, rounding down", (start, end, expected) => {
    expect(ass([{ start, end, text: "x", words: [] }])).toContain(expected);
  });
});

describe("cues without word timings", () => {
  it("spread the segment's text over its time", () => {
    const cues = buildCaptionCues(
      { text: "", durationSec: 4, segments: [{ text: "alpha beta gamma delta", start: 0, end: 4 }] }, 1, 4, { maxWordsPerCue: 2 },
    );
    expect(cues.map((c) => c.text).join(" ")).toBe("beta gamma delta");
    for (const c of cues) expect(c.end).toBeLessThanOrEqual(3);
  });
});

describe("caption adjustments", () => {
  it("are equal when they render the same, so a clip isn't rendered twice", () => {
    const same: [CaptionStyle, unknown][] = [
      ["classic", undefined], ["classic", {}], ["classic", { color: "auto", size: "medium", position: "bottom", mode: "word" }],
      ["minimal", { mode: "phrase" }], ["none", { color: "red" }], ["classic", { color: "javascript:", other: 1 }],
    ];
    for (const [style, look] of same) expect(storeLook(style, look)).toBeNull();
    expect(storeLook("classic", { size: "large", color: "red" })).toBe(storeLook("classic", { color: "red", size: "large" }));
  });
  it("survive being stored, and nonsense in the database is ignored", () => {
    const look = normalizeLook("bold", { color: "blue", mode: "phrase" });
    expect(readLook("bold", storeLook("bold", look))).toEqual(look);
    for (const bad of [null, "", "{", "[1]", '"x"', '{"size":"huge"}']) expect(readLook("bold", bad)).toEqual({});
  });
});
