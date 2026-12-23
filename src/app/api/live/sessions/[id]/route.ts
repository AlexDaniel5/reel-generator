import { ok, fail } from "@/server/http";
import { getSession, stopMonitor } from "@/server/services/live-service";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return ok(await getSession(id));
  } catch (e) {
    return fail(e);
  }
}

/** Stop the monitor for this session (graceful: pending clips are finished). */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return ok(await stopMonitor(id));
  } catch (e) {
    return fail(e);
  }
}
