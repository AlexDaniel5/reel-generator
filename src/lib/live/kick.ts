import { execFile } from "node:child_process";
import { run } from "@/lib/video/ffmpeg";
import { logger } from "@/lib/logger";
import type { ChannelInfo } from "./types";

/**
 * Minimal Kick.com client: channel status / signed HLS playback URL, plus the
 * endpoints the realtime chat needs. Kick sits behind Cloudflare; these public
 * JSON endpoints answer normal browser-like requests. If the channel endpoint is
 * ever blocked, `resolvePlaybackUrl` falls back to yt-dlp's Kick extractor.
 */

export const KICK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const KICK_HEADERS: Record<string, string> = {
  "User-Agent": KICK_UA,
  Accept: "application/json",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: "https://kick.com",
  Referer: "https://kick.com/",
};

/** Accepts "xqc", "kick.com/xqc", "https://kick.com/xqc?foo" → "xqc". */
export function parseKickChannel(input: string): string | null {
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{2,40}$/.test(s)) return s.toLowerCase();
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (!/(^|\.)kick\.com$/i.test(u.hostname)) return null;
    const slug = u.pathname.split("/").filter(Boolean)[0];
    return slug && /^[A-Za-z0-9_-]{2,40}$/.test(slug) ? slug.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Kick's API is behind Cloudflare bot management, which scores the TLS
 * fingerprint: Node's fetch (undici/OpenSSL) gets 403 challenge pages after a
 * while, while the OS `curl` (Schannel on Windows, SecureTransport/OpenSSL
 * builds elsewhere — shipped with Windows 10+, macOS and most Linux) passes.
 * So JSON API calls go through curl first and fall back to fetch.
 */
let curlUsable: boolean | null = null;
const CURL_BIN = process.platform === "win32" ? "C:\\Windows\\System32\\curl.exe" : "curl";

function curlJson<T>(url: string, init: RequestInit, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const headers = { ...KICK_HEADERS, ...(init.headers as Record<string, string> | undefined) };
    const args = ["-sS", "--compressed", "-m", String(Math.ceil(timeoutMs / 1000)), "-w", "\n%{http_code}"];
    args.push("-X", (init.method ?? "GET").toUpperCase());
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (typeof init.body === "string") args.push("--data-binary", init.body);
    args.push(url);
    execFile(CURL_BIN, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) return reject(Object.assign(new Error(`curl failed: ${err.message}`), { curlMissing: (err as NodeJS.ErrnoException).code === "ENOENT" }));
      const out = String(stdout);
      const nl = out.lastIndexOf("\n");
      const status = Number(out.slice(nl + 1).trim());
      const body = out.slice(0, nl);
      if (status < 200 || status >= 300) {
        return reject(new Error(`HTTP ${status} for ${new URL(url).pathname}: ${body.slice(0, 120)}`));
      }
      try {
        resolve(JSON.parse(body) as T);
      } catch {
        reject(new Error(`invalid JSON from ${new URL(url).pathname}`));
      }
    });
  });
}

async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  if (curlUsable !== false) {
    try {
      const r = await curlJson<T>(url, init, timeoutMs);
      curlUsable = true;
      return r;
    } catch (e) {
      if ((e as { curlMissing?: boolean }).curlMissing) {
        curlUsable = false;
        logger.warn("system curl not found; using fetch for Kick API (may hit Cloudflare 403s)");
      } else throw e;
    }
  }
  return fetchJsonNode<T>(url, init, timeoutMs);
}

async function fetchJsonNode<T>(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      headers: { ...KICK_HEADERS, ...(init.headers as Record<string, string> | undefined) },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} for ${new URL(url).pathname}: ${body.slice(0, 120)}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

interface RawChannel {
  id: number;
  slug: string;
  playback_url?: string | null;
  chatroom?: { id: number };
  livestream?: {
    id: number;
    is_live?: boolean;
    session_title?: string;
    viewer_count?: number;
    categories?: Array<{ name: string }>;
  } | null;
}

export async function getChannelInfo(slug: string): Promise<ChannelInfo> {
  const raw = await fetchJson<RawChannel>(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`);
  const ls = raw.livestream ?? null;
  return {
    slug: raw.slug,
    channelId: raw.id,
    chatroomId: raw.chatroom?.id ?? raw.id,
    isLive: !!ls && ls.is_live !== false,
    playbackUrl: raw.playback_url ?? null,
    title: ls?.session_title ?? "",
    category: ls?.categories?.[0]?.name ?? null,
    viewers: ls?.viewer_count ?? 0,
    livestreamId: ls?.id ?? null,
  };
}

/** Last-resort playback URL via yt-dlp's Kick extractor. */
export async function playbackUrlViaYtdlp(ytdlp: string, slug: string): Promise<string | null> {
  try {
    const { stdout } = await run(ytdlp, ["-g", "--no-warnings", `https://kick.com/${slug}`], {
      timeoutMs: 60_000,
    });
    const url = stdout.trim().split(/\r?\n/).find((l) => l.startsWith("http"));
    return url ?? null;
  } catch (e) {
    logger.warn("yt-dlp playback url fallback failed", { cause: (e as Error).message });
    return null;
  }
}

// ---- realtime chat endpoints -------------------------------------------------

export async function getChatSocketUrl(chatroomId: number, clientId: string): Promise<string> {
  const j = await fetchJson<{
    data?: { connections?: Array<{ provider: string; credentials?: { url?: string } }> };
  }>(`https://web.kick.com/api/v1/realtime/channels/${chatroomId}/chat/connection`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client: { id: clientId, type: "web" },
      capabilities: { accepted_providers: [{ provider: "centrifugo" }] },
    }),
  });
  const conn = j.data?.connections?.find((c) => c.provider === "centrifugo");
  const url = conn?.credentials?.url;
  if (!url) throw new Error("Kick did not return a centrifugo chat connection");
  return url;
}

export async function getChatToken(clientId: string): Promise<string> {
  const j = await fetchJson<{ data?: { token?: string } }>(
    "https://web.kick.com/api/v1/realtime/auth/connection",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId }),
    },
  );
  if (!j.data?.token) throw new Error("Kick did not return a chat token");
  return j.data.token;
}

export interface RawHistoryMessage {
  id: string;
  content: string;
  type: string;
  created_at: string;
  sender: {
    id: number;
    username: string;
    identity?: { badges?: Array<{ type: string }> };
  };
}

/** Recent chat history (used as a polling fallback when the socket is down). */
export async function getChatHistory(chatroomId: number): Promise<RawHistoryMessage[]> {
  const j = await fetchJson<{ data?: { messages?: RawHistoryMessage[] } }>(
    `https://web.kick.com/api/v1/chat/${chatroomId}/history`,
  );
  return j.data?.messages ?? [];
}

/** VOD chat replay: messages from `startIso` onward (a few seconds per page). */
export async function getChatReplay(channelId: number, startIso: string): Promise<RawHistoryMessage[]> {
  const j = await fetchJson<{ data?: { messages?: RawHistoryMessage[] } }>(
    `https://kick.com/api/v2/channels/${channelId}/messages?start_time=${encodeURIComponent(startIso)}`,
  );
  return j.data?.messages ?? [];
}
