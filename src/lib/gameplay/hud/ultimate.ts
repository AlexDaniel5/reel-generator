import type { HudModel, HudRegion } from "../types";

/**
 * Super Smash Bros. Ultimate HUD model for a standard 2-player match.
 *
 * The damage percentages sit along the bottom of the frame, left and right of
 * centre. Regions are expressed as fractions of the frame so they work at any
 * resolution. These are deliberately generous boxes around each percentage
 * number (which includes the smaller decimal part); OCR tolerates surrounding
 * slack better than a too-tight crop that clips a digit.
 *
 * Tournament overlays shift the HUD, so each edge is overridable via env
 * (parsed in config). Defaults are tuned for the common full-screen Ultimate
 * layout where the two percentages are mirrored about the horizontal centre.
 */

const DEFAULT_LEFT: HudRegion = { x: 0.30, y: 0.80, w: 0.14, h: 0.13 };
const DEFAULT_RIGHT: HudRegion = { x: 0.56, y: 0.80, w: 0.14, h: 0.13 };

export function ultimateHudModel(overrides?: {
  left?: Partial<HudRegion>;
  right?: Partial<HudRegion>;
}): HudModel {
  return {
    name: "smash_ultimate",
    left: { ...DEFAULT_LEFT, ...overrides?.left },
    right: { ...DEFAULT_RIGHT, ...overrides?.right },
  };
}

export const ULTIMATE_HUD_DEFAULTS = { left: DEFAULT_LEFT, right: DEFAULT_RIGHT };
