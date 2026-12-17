import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import { getStorage, normalizeKey } from "@/lib/storage";
import { fail } from "@/server/http";
import { errors } from "@/lib/errors";
import { sanitizeFilename } from "@/utils/fs";

/**
 * Serve stored media (source videos and rendered clips). Access is restricted
 * to the `projects/` subtree and path traversal is rejected by the storage
 * provider. Supports HTTP Range so <video> can seek and preview; bytes are
 * streamed from disk rather than buffering the whole file per request.
 */
export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  json: "application/json",
};

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  try {
    const { path: segments } = await params;
    const storagePath = normalizeKey(segments.map((s) => decodeURIComponent(s)).join("/"));

    // Only expose the projects subtree.
    if (!storagePath.startsWith("projects/")) throw errors.notFound();

    const storage = getStorage();
    if (!(await storage.exists(storagePath))) throw errors.fileNotFound();

    const total = await storage.size(storagePath);
    const ext = storagePath.split(".").pop()?.toLowerCase() ?? "";
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";

    const download = req.nextUrl.searchParams.get("download");
    const extraHeaders: Record<string, string> = { "Cache-Control": "no-cache" };
    if (download !== null) {
      const name = sanitizeFilename(download || "clip", "clip");
      extraHeaders["Content-Disposition"] = `attachment; filename="${name}.${ext || "bin"}"`;
    }

    const toWeb = (s: ReturnType<typeof storage.stream>) =>
      Readable.toWeb(s) as unknown as ReadableStream<Uint8Array>;

    const range = req.headers.get("range");
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        let start: number;
        let end: number;
        if (!match[1] && match[2]) {
          // Suffix range: last N bytes.
          start = Math.max(0, total - parseInt(match[2], 10));
          end = total - 1;
        } else {
          start = match[1] ? parseInt(match[1], 10) : 0;
          end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        }
        if (start >= total || start > end) {
          return new NextResponse(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${total}` },
          });
        }
        return new NextResponse(toWeb(storage.stream(storagePath, { start, end })), {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(end - start + 1),
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes",
            ...extraHeaders,
          },
        });
      }
    }

    return new NextResponse(toWeb(storage.stream(storagePath)), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        ...extraHeaders,
      },
    });
  } catch (e) {
    return fail(e);
  }
}
