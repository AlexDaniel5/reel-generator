/** Inclusive byte positions, as in Content-Range. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a Range header for a file of `total` bytes (RFC 9110, section 14).
 * Returns null when the header should be ignored and the whole file sent: it is
 * absent, malformed, or asks for several ranges, which servers may decline.
 */
export function parseRange(
  header: string | null,
  total: number,
): ByteRange | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    // "-N" means the last N bytes, not bytes 0 to N.
    const length = Math.min(Number(match[2]), total);
    return length === 0 ? "unsatisfiable" : { start: total - length, end: total - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : total - 1;
  if (match[2] && end < start) return null;
  if (start >= total) return "unsatisfiable";
  return { start, end: Math.min(end, total - 1) };
}
