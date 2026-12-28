import type { CaptionLook, CaptionStyle } from "@/types";
import {
  CAPTION_COLORS,
  CAPTION_EXISTING,
  CAPTION_MODES,
  CAPTION_POSITIONS,
  CAPTION_SIZES,
} from "@/types";

/*
 * What a caption style can be adjusted with. Used by the page as well as the
 * renderer, so nothing here may depend on the server.
 */

/** What a style looks like when nothing about it was changed. */
export function defaultLook(style: CaptionStyle): Required<CaptionLook> {
  return {
    color: "auto",
    size: "medium",
    position: "bottom",
    mode: style === "minimal" ? "phrase" : "word",
    existing: "auto",
  };
}

/** The highlight colours as they look on a light and on a dark background. */
export const HIGHLIGHT_COLORS = {
  red: { onLight: "#D63A1E", onDark: "#FF5A3C" },
  yellow: { onLight: "#D97706", onDark: "#FFE100" },
  green: { onLight: "#12893F", onDark: "#3BF070" },
  blue: { onLight: "#1F5FE0", onDark: "#52B7FF" },
  pink: { onLight: "#D6247F", onDark: "#FF69B8" },
} as const;

const OPTIONS = {
  color: CAPTION_COLORS,
  size: CAPTION_SIZES,
  position: CAPTION_POSITIONS,
  mode: CAPTION_MODES,
  existing: CAPTION_EXISTING,
} as const;

/**
 * A look with everything that is unknown, or no different from the style's own
 * default, left out: two looks that render the same are then equal.
 */
export function normalizeLook(style: CaptionStyle, look: unknown): CaptionLook {
  const given = (look ?? {}) as Record<string, unknown>;
  const defaults = defaultLook(style) as Record<string, string>;
  if (style === "none") return {};
  return Object.fromEntries(
    Object.entries(OPTIONS)
      .filter(([k, allowed]) => (allowed as readonly unknown[]).includes(given[k]) && given[k] !== defaults[k])
      .map(([k]) => [k, given[k]]),
  );
}

/** How a look is kept in the database: null when it is simply the style's own. */
export function storeLook(style: CaptionStyle, look: unknown): string | null {
  const normal = normalizeLook(style, look);
  return Object.keys(normal).length > 0 ? JSON.stringify(normal) : null;
}

export function readLook(style: CaptionStyle, stored: string | null): CaptionLook {
  try {
    return normalizeLook(style, stored ? JSON.parse(stored) : {});
  } catch {
    return {};
  }
}
