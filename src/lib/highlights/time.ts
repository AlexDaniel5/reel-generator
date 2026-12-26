/** Seconds as the "m:ss" stamp drawn on every frame the model sees. */
export function stamp(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Read a "m:ss" (or "h:mm:ss", or plain seconds) stamp back. Null if it isn't one. */
export function parseStamp(text: string): number | null {
  const parts = text.trim().split(":").map(Number);
  if (parts.length === 0 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}
