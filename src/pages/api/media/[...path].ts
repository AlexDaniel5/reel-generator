import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { NextApiRequest, NextApiResponse } from "next";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { getStorage, normalizeKey } from "@/lib/storage";
import { describeError } from "@/server/http";
import { parseRange } from "@/server/range";
import { sanitizeFilename } from "@/utils/fs";

const CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
};

/**
 * Serve stored media (source videos, rendered clips and thumbnails). Access is restricted
 * to the `projects/` subtree and path traversal is rejected by the storage
 * provider. Supports HTTP Range so <video> can seek and preview.
 *
 * This one route lives in `pages/` rather than `app/` because app route handlers
 * can't send Content-Length: Next.js removes it from their responses (since
 * 15.5.29, a security fix). Without it, downloads show no size or progress. An
 * API route here writes to the Node response directly, so it can.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD").status(405).end();
      return;
    }
    const segments = req.query.path;
    const storagePath = path.posix.normalize(
      normalizeKey(Array.isArray(segments) ? segments.join("/") : ""),
    );

    // Only expose the projects subtree, judged after resolving any "..": the
    // storage root also holds the live clipper's chat logs and work files.
    if (!storagePath.startsWith("projects/")) throw errors.notFound();

    const storage = getStorage();
    const total = await storage.size(storagePath);
    if (total === null) throw errors.fileNotFound();

    res.setHeader("Accept-Ranges", "bytes");
    const range = parseRange(req.headers.range ?? null, total);
    if (range === "unsatisfiable") {
      res.setHeader("Content-Range", `bytes */${total}`).status(416).end();
      return;
    }

    const ext = path.posix.extname(storagePath).toLowerCase();
    res.setHeader("Content-Type", CONTENT_TYPES[ext] ?? "application/octet-stream");
    // A clip keeps its URL when it is re-rendered, so don't reuse an old copy.
    res.setHeader("Cache-Control", "no-cache");
    const { download } = req.query;
    if (download !== undefined) {
      const name = sanitizeFilename(String(download) || "clip", "clip");
      res.setHeader("Content-Disposition", `attachment; filename="${name}${ext}"`);
    }

    const { start, end } = range ?? { start: 0, end: total - 1 };
    if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
    res.setHeader("Content-Length", end - start + 1);
    res.status(range ? 206 : 200);
    if (req.method === "HEAD" || total === 0) {
      res.end();
      return;
    }
    // Streamed, so previewing a long source video doesn't load it into memory.
    await pipeline(storage.stream(storagePath, { start, end }), res);
  } catch (e) {
    if (res.headersSent) {
      // Mid-transfer. Usually the viewer seeking or closing the tab, which is
      // normal; otherwise dropping the connection is all that can be done.
      if ((e as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
        logger.error("media transfer failed", { cause: e });
      }
      res.destroy();
      return;
    }
    const { status, body } = describeError(e);
    res.status(status).json(body);
  }
}

export const config = {
  api: {
    responseLimit: false, // videos are meant to be large
    externalResolver: true, // the response ends when the stream does
  },
};
