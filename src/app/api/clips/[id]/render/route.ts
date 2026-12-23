import { NextRequest } from "next/server";
import { requeueClip } from "@/server/services/clip-service";
import { ok, fail } from "@/server/http";

/** Re-trigger rendering for an existing clip (e.g. after a failure). */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const clip = await requeueClip(id);
    return ok({ id: clip.id, status: clip.status });
  } catch (e) {
    return fail(e);
  }
}
