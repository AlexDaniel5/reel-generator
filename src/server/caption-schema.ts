import { z } from "zod";
import {
  CAPTION_COLORS,
  CAPTION_EXISTING,
  CAPTION_MODES,
  CAPTION_POSITIONS,
  CAPTION_SIZES,
} from "@/types";

/** Adjustments to a caption style, as the API accepts them. */
export const captionLookSchema = z.object({
  color: z.enum(CAPTION_COLORS).optional(),
  size: z.enum(CAPTION_SIZES).optional(),
  position: z.enum(CAPTION_POSITIONS).optional(),
  mode: z.enum(CAPTION_MODES).optional(),
  existing: z.enum(CAPTION_EXISTING).optional(),
});

/** Corrected words, as the API accepts them. */
export const wordFixesSchema = z
  .array(
    z.object({
      start: z.number().nonnegative(),
      end: z.number().positive().optional(),
      heard: z.string().max(100),
      text: z.string().max(200),
    }),
  )
  .max(1000);
