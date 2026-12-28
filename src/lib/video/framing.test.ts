import { describe, it, expect } from "vitest";
import { APP_UI, blurTextPlan, CenterCropStrategy, computeBlurLayout, computeFitLayout, fitTextPlan, TARGET_HEIGHT, TARGET_WIDTH } from "./framing";
import { CAPTION_POSITIONS } from "@/types";

describe("CenterCropStrategy", () => {
  const strat = new CenterCropStrategy();

  it("crops a 16:9 source to the tallest centered 9:16 rectangle", () => {
    const crop = strat.getCrop(
      { width: 1280, height: 720, fps: 30, durationSec: 100 },
      { start: 0, end: 30 },
    );
    expect(crop.height).toBe(720); // full height
    // width ~= 720 * 9/16 = 405 -> even
    expect(crop.width % 2).toBe(0);
    expect(crop.width).toBeLessThan(720);
    // centered horizontally
    expect(crop.x).toBe(Math.floor((1280 - crop.width) / 2));
    expect(crop.y).toBe(0);
    expect(crop.targetWidth).toBe(TARGET_WIDTH);
    expect(crop.targetHeight).toBe(TARGET_HEIGHT);
  });

  it("keeps full width for a portrait source and crops height", () => {
    const crop = strat.getCrop(
      { width: 720, height: 1600, fps: 30, durationSec: 100 },
      { start: 0, end: 30 },
    );
    expect(crop.width).toBe(720);
    expect(crop.height).toBeLessThanOrEqual(1600);
    expect(crop.width % 2).toBe(0);
    expect(crop.height % 2).toBe(0);
  });

  it("never produces a crop larger than the source", () => {
    const crop = strat.getCrop(
      { width: 1080, height: 1080, fps: 30, durationSec: 100 },
      { start: 0, end: 30 },
    );
    expect(crop.width).toBeLessThanOrEqual(1080);
    expect(crop.height).toBeLessThanOrEqual(1080);
  });
});

describe("the blur layout", () => {
  const layout = (width: number, height: number) =>
    computeBlurLayout({ width, height, fps: 30, durationSec: 10 });

  it("cuts the sides off a wide video, equally, to cover three quarters of the frame", () => {
    expect(layout(1280, 720)).toEqual({ crop: { x: 370, y: 0, width: 540, height: 720 }, y: 240, height: 1440 });
  });
  it("shows an upright video whole, filling the frame", () => {
    expect(layout(1080, 1920)).toEqual({ crop: { x: 0, y: 0, width: 1080, height: 1920 }, y: 0, height: 1920 });
    expect(layout(406, 720)).toMatchObject({ y: 0, height: 1920 }); // not quite 9:16
  });
  it.each([[1280, 720], [640, 480], [720, 720], [600, 900], [406, 720], [720, 1600], [853, 480], [2560, 1080]])(
    "never distorts the picture or leaves the source (%ix%i)",
    (width, height) => {
      const { crop, y, height: shown } = layout(width, height);
      expect(crop.x).toBeGreaterThanOrEqual(0);
      expect(crop.y).toBeGreaterThanOrEqual(0);
      expect(crop.x + crop.width).toBeLessThanOrEqual(width);
      expect(crop.y + crop.height).toBeLessThanOrEqual(height);
      expect(Math.abs(crop.width / crop.height / (TARGET_WIDTH / shown) - 1)).toBeLessThan(0.01);
      expect(shown).toBeGreaterThanOrEqual(1440);
      expect(y * 2 + shown).toBe(TARGET_HEIGHT);
      for (const n of [crop.width, crop.height, y, shown]) expect(n % 2).toBe(0);
    },
  );
  it.each(CAPTION_POSITIONS)("has its captions on the picture, clear of the app's interface (%s)", (position) => {
    const { title, caption } = blurTextPlan(position);
    const { y } = layout(1280, 720);
    expect(title).toBeNull();
    expect(caption.top).toBeGreaterThan(y);
    expect(caption.bottom).toBeLessThanOrEqual(TARGET_HEIGHT - APP_UI.bottom);
  });
});

describe("where the text goes around a fitted video", () => {
  const sizes = { "16:9": [1280, 720], "4:3": [640, 480], square: [720, 720], portrait: [406, 720] } as const;
  const cases = Object.entries(sizes).flatMap(([name, [width, height]]) =>
    CAPTION_POSITIONS.map((position) => ({ name, width, height, position })));
  it.each(cases)("captions of a $name video, $position, are clear of the app's interface", ({ width, height, position }) => {
    const fit = computeFitLayout({ width, height, fps: 30, durationSec: 10 });
    const { title, caption, captionOnVideo } = fitTextPlan(fit, position);
    expect(caption.bottom).toBeLessThanOrEqual(TARGET_HEIGHT - APP_UI.bottom);
    expect(caption.bottom - caption.top).toBeGreaterThanOrEqual(200);
    expect(caption.top).toBeGreaterThanOrEqual(title.bottom);
    const overlaps = caption.top < fit.y + fit.videoHeight && caption.bottom > fit.y;
    expect(captionOnVideo).toBe(overlaps);
  });
  it("leaves a wide video uncovered unless captions are wanted on it", () => {
    const fit = computeFitLayout({ width: 1280, height: 720, fps: 30, durationSec: 10 });
    expect(CAPTION_POSITIONS.map((p) => fitTextPlan(fit, p).captionOnVideo)).toEqual([false, true, false]);
  });
});
