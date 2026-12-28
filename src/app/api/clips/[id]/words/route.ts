import { NextRequest } from "next/server";
import { getClipWords } from "@/server/services/clip-service";
import { ok, fail } from "@/server/http";

/** The words of a clip's captions, and which of them may be wrong. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    return ok(await getClipWords(id));
  } catch (e) {
    return fail(e);
  }
}
