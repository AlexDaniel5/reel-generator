import { describe, expect, it } from "vitest";
import { partsOf } from "./patch";
import { removeCaptions, type Sighting, type Strip } from "./restore";

const [WIDTH, HEIGHT, LINE] = [360, 80, 24];
const FRAME = WIDTH * HEIGHT * 1.5;

/** Something with shapes in it, that moves sideways by `shift` pixels. */
function scene(x: number, y: number, shift: number): number {
  const u = x + shift;
  return 110 + 45 * Math.sin(u / 23) + 25 * Math.cos(y / 9 + u / 40);
}

/** Letter-like strokes: uprights and bars 3 px thick, from x0 to x1. */
function isLetter(x: number, y: number, x0: number, x1: number, kind: number): boolean {
  if (x < x0 || x >= x1 || y < 30 || y >= 50) return false;
  const inLetter = (x - x0) % 14;
  const bar = [30, 38, 47][(Math.floor((x - x0) / 14) + kind) % 3]!;
  return inLetter < 3 || (inLetter < 10 && y >= bar && y < bar + 3);
}

interface Caption {
  from: number;
  to: number;
  x0: number;
  x1: number;
  /** How much shows through the black plate around it, if there is one. */
  through?: number;
}

function film(frames: number, captions: Caption[], moves = 2): { strip: Strip; truth: Uint8Array } {
  const truth = new Uint8Array(frames * FRAME).fill(128);
  for (let f = 0; f < frames; f++) {
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) truth[f * FRAME + y * WIDTH + x] = Math.round(scene(x, y, moves * f));
    }
  }
  const data = truth.slice();
  captions.forEach(({ from, to, x0, x1, through }, kind) => {
    for (let f = from; f < to; f++) {
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          const p = f * FRAME + y * WIDTH + x;
          const plate = through !== undefined && x >= x0 - 10 && x < x1 + 10 && y >= 22 && y < 58;
          if (plate) data[p] = Math.round(16 + through * (data[p]! - 16));
          if (isLetter(x, y, x0, x1, kind)) data[p] = 235;
        }
      }
    }
  });
  return { strip: { width: WIDTH, height: HEIGHT, data }, truth };
}

const sighted = (c: Caption, frame: number): Sighting => ({ frame, x0: c.x0, x1: c.x1, y0: 30, y1: 50 });

const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** The average difference in brightness within the area of the captions. */
function error(data: Uint8Array, truth: Uint8Array, from: number, to: number): number {
  let [sum, n] = [0, 0];
  for (let f = from; f < to; f++) {
    for (let y = 18; y < 62; y++) {
      for (let x = 60; x < 300; x++, n++) {
        const p = f * FRAME + y * WIDTH + x;
        sum += Math.abs(data[p]! - truth[p]!);
      }
    }
  }
  return sum / n;
}

describe("taking captions out of the picture", () => {
  const first: Caption = { from: 10, to: 30, x0: 90, x1: 270 };
  const second: Caption = { from: 30, to: 50, x0: 80, x1: 250 };

  it("leaves what was behind the letters, for exactly as long as they are there", async () => {
    const { strip, truth } = film(60, [first, second]);
    const before = error(strip.data, truth, 10, 50);
    const gone = await removeCaptions(strip, [sighted(first, 20), sighted(second, 40)], LINE);
    expect(gone).toEqual([
      { from: 10, to: 30 },
      { from: 30, to: 50 },
    ]);
    expect(error(strip.data, truth, 10, 50)).toBeLessThan(before / 12);
    // Nothing is touched while there is no caption.
    expect(same(strip.data.subarray(0, 10 * FRAME), truth.subarray(0, 10 * FRAME))).toBe(true);
    expect(same(strip.data.subarray(50 * FRAME), truth.subarray(50 * FRAME))).toBe(true);
  });

  it("undoes a plate that the picture shows through", async () => {
    const plated = [first, second].map((c) => ({ ...c, through: 0.4 }));
    const { strip, truth } = film(60, plated);
    const before = error(strip.data, truth, 10, 50);
    const gone = await removeCaptions(strip, [sighted(first, 20), sighted(second, 40)], LINE);
    expect(gone).toHaveLength(2);
    expect(error(strip.data, truth, 10, 50)).toBeLessThan(before / 12);
  });

  it("finds a caption between two others that nobody looked at", async () => {
    const between: Caption = { from: 24, to: 36, x0: 100, x1: 240 };
    const [a, b] = [{ ...first, to: 24 }, { ...second, from: 36 }];
    const { strip, truth } = film(60, [a, between, b]);
    const gone = await removeCaptions(strip, [sighted(a, 15), sighted(b, 45)], LINE);
    expect(gone).toContainEqual({ from: 24, to: 36 });
    expect(error(strip.data, truth, 24, 36)).toBeLessThan(4);
  });

  it("uses what other frames show where nothing moves", async () => {
    // Nothing around a letter tells how lines go on behind it.
    const { strip, truth } = film(40, [{ ...first, to: 40 }], 0);
    const lines = (d: Uint8Array) => {
      for (let f = 0; f < 40; f++) {
        for (let y = 0; y < HEIGHT; y++) {
          for (let x = 0; x < WIDTH; x++) {
            const p = f * FRAME + y * WIDTH + x;
            if ((x + y) % 31 < 2 && d[p] !== 235) d[p] = 30;
          }
        }
      }
    };
    lines(truth);
    lines(strip.data);
    await removeCaptions(strip, [sighted(first, 20)], LINE);
    expect(error(strip.data, truth, 10, 40)).toBeLessThan(1);
  });

  it("changes nothing if nothing can be seen through the plate", async () => {
    const { strip } = film(60, [{ ...first, through: 0 }]);
    const before = strip.data.slice();
    expect(await removeCaptions(strip, [sighted(first, 20)], LINE)).toEqual([]);
    expect(same(strip.data, before)).toBe(true);
  });

  it("changes nothing if there is no caption after all", async () => {
    const { strip } = film(30, []);
    const before = strip.data.slice();
    expect(await removeCaptions(strip, [sighted(first, 20)], LINE)).toEqual([]);
    expect(same(strip.data, before)).toBe(true);
  });
});

describe("working on a long strip in parts", () => {
  const seen = Array.from({ length: 40 }, (_, i) => ({ frame: 25 * i, x0: 0, x1: 9, y0: 0, y1: 9 }));

  it("covers every frame once, in parts of a bearable size", () => {
    const parts = partsOf(1000, seen, 300);
    expect(parts[0]!.from).toBe(0);
    expect(parts.at(-1)!.to).toBe(1000);
    parts.slice(1).forEach((p, i) => expect(p.from).toBe(parts[i]!.to));
    for (const p of parts) expect(p.to - p.from).toBeLessThanOrEqual(300);
  });

  it("knows a caption that was cut in two in both parts", () => {
    const [one, two] = partsOf(400, seen, 300);
    expect(one!.to).toBe(300);
    expect(one!.seen.at(-1)!.frame).toBe(299);
    expect(two!.seen[0]!.frame).toBe(0);
  });

  it("does without sightings, and leaves a short one whole", () => {
    expect(partsOf(700, [], 300).map((p) => p.to)).toEqual([300, 600, 700]);
    expect(partsOf(100, seen, 300)).toHaveLength(1);
  });
});
