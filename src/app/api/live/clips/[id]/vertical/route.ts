import { ok, fail } from "@/server/http";
import { renderVertical } from "@/server/services/live-service";

export const dynamic = "force-dynamic";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return ok(await renderVertical(id), 202);
  } catch (e) {
    return fail(e);
  }
}
