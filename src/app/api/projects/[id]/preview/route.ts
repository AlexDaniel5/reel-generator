import { NextRequest } from "next/server";
import { z } from "zod";
import { captionLookSchema, wordFixesSchema } from "@/server/caption-schema";
import { fail } from "@/server/http";
import { renderPreview } from "@/server/services/preview-service";
import { errors } from "@/lib/errors";
import { CAPTION_NOTE_HEADER, CAPTION_STYLES } from "@/types";

const bodySchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().positive(),
  title: z.string().max(200).default(""),
  captionStyle: z.enum(CAPTION_STYLES),
  captionLook: captionLookSchema.default({}),
  wordFixes: wordFixesSchema.default([]),
});

/** A few seconds of a clip as it would be rendered. Answers with the mp4 itself. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const parsed = bodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw errors.validation("Invalid preview request.");
    const { captionLook: look, ...want } = parsed.data;
    const { video, note } = await renderPreview(id, { ...want, look }, req.signal);
    return new Response(new Uint8Array(video), {
      headers: {
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
        ...(note ? { [CAPTION_NOTE_HEADER]: encodeURIComponent(note) } : {}),
      },
    });
  } catch (e) {
    return fail(e);
  }
}
