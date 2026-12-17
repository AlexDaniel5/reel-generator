import { NextRequest } from "next/server";
import { z } from "zod";
import { ok, fail } from "@/server/http";
import { errors } from "@/lib/errors";
import { listSessions, startMonitor } from "@/server/services/live-service";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return ok(await listSessions());
  } catch (e) {
    return fail(e);
  }
}

const StartBody = z.object({ channel: z.string().min(2).max(200) });

export async function POST(req: NextRequest) {
  try {
    const parsed = StartBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw errors.validation("A channel is required.");
    return ok(await startMonitor(parsed.data.channel), 201);
  } catch (e) {
    return fail(e);
  }
}
