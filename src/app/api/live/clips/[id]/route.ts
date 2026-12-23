import { NextRequest } from "next/server";
import { z } from "zod";
import { ok, fail } from "@/server/http";
import { errors } from "@/lib/errors";
import { deleteClip, updateClip } from "@/server/services/live-service";

export const dynamic = "force-dynamic";

const Patch = z.object({ starred: z.boolean().optional(), title: z.string().min(1).max(200).optional() });

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const parsed = Patch.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw errors.validation("Invalid clip update.");
    return ok(await updateClip(id, parsed.data));
  } catch (e) {
    return fail(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return ok(await deleteClip(id));
  } catch (e) {
    return fail(e);
  }
}
