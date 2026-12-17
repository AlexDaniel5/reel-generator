import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { getChatHistory, getChatSocketUrl, getChatToken, type RawHistoryMessage } from "./kick";
import type { ChatMessage } from "./types";

/**
 * Kick chat ingest over Kick's Centrifugo realtime socket.
 *
 * Protocol (observed from kick.com, Dec 2026):
 *   POST web.kick.com/api/v1/realtime/channels/<channelId>/chat/connection → ws url
 *   POST web.kick.com/api/v1/realtime/auth/connection {client_id}       → JWT
 *   ws: {"id":1,"connect":{"token":…}}  then {"id":2,"subscribe":{"channel":"chatrooms.<id>.v2"}}
 *   server pings are `{}` and must be answered with `{}`.
 *
 * Robustness: reconnects with exponential backoff; reconnects proactively
 * before the connection token's TTL lapses; a watchdog reconnects if no frame
 * (not even a ping) arrives for 60s; while the socket is down it polls the
 * chat-history endpoint so a reaction burst isn't missed entirely. Messages are
 * de-duplicated by id across both paths.
 */

const EMOTE_RE = /\[emote:(\d+):([^\]]+)\]/g;
// Bots and command spam aren't audience reactions.
const BOT_USERS = new Set(["botrix", "kickbot", "fossabot", "nightbot", "streamelements"]);

export function parseEmotes(content: string): { text: string; emotes: string[] } {
  const emotes: string[] = [];
  const text = content
    .replace(EMOTE_RE, (_m, _id, name: string) => {
      emotes.push(name);
      return ` ${name} `;
    })
    .replace(/\s+/g, " ")
    .trim();
  return { text, emotes };
}

interface ChatEvents {
  message: [ChatMessage];
  status: [{ connected: boolean; mode: "socket" | "polling" | "down"; error?: string }];
}

export class KickChat extends EventEmitter<ChatEvents> {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoffMs = 1_000;
  private lastFrameAt = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  connected = false;

  constructor(
    private readonly channelId: number,
    private readonly chatroomId: number,
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    void this.connect();
    this.watchdog = setInterval(() => {
      if (this.ws && this.connected && Date.now() - this.lastFrameAt > 60_000) {
        logger.warn("chat socket silent for 60s; reconnecting");
        this.ws.close();
      }
    }, 10_000);
  }

  stop(): void {
    this.stopped = true;
    for (const t of [this.watchdog, this.refreshTimer, this.reconnectTimer]) if (t) clearTimeout(t);
    if (this.watchdog) clearInterval(this.watchdog);
    this.stopPolling();
    this.ws?.close();
    this.ws = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const clientId = randomUUID();
    let url: string;
    let token: string;
    try {
      url = await getChatSocketUrl(this.channelId, clientId);
      token = await getChatToken(clientId);
    } catch (e) {
      this.onDown((e as Error).message);
      return;
    }

    const ws = new WebSocket(url);
    this.ws = ws;
    let msgId = 0;
    const send = (o: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
    };

    ws.onopen = () => send({ id: ++msgId, connect: { token, name: "js" } });
    ws.onmessage = (ev) => {
      this.lastFrameAt = Date.now();
      for (const line of String(ev.data).split("\n")) {
        if (!line) continue;
        let m: Record<string, any>;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (Object.keys(m).length === 0) {
          send({}); // pong
          continue;
        }
        if (m.connect) {
          const ttl = Number(m.connect.ttl) || 0;
          send({ id: ++msgId, subscribe: { channel: `chatrooms.${this.chatroomId}.v2` } });
          // Reconnect a little before the token expires.
          if (ttl > 120) {
            if (this.refreshTimer) clearTimeout(this.refreshTimer);
            this.refreshTimer = setTimeout(() => ws.close(), (ttl - 60) * 1000);
          }
          continue;
        }
        if (m.subscribe !== undefined && m.id) {
          this.connected = true;
          this.backoffMs = 1_000;
          this.stopPolling();
          this.emit("status", { connected: true, mode: "socket" });
          logger.info("chat socket subscribed", { chatroom: this.chatroomId });
          continue;
        }
        if (m.error) {
          logger.warn("chat socket error frame", { error: m.error });
          continue;
        }
        const pub = m.push?.pub?.data;
        if (pub && typeof pub.event === "string" && pub.event.endsWith("ChatMessageEvent")) {
          try {
            const d = typeof pub.data === "string" ? JSON.parse(pub.data) : pub.data;
            this.handleRaw(d, Date.now());
          } catch {
            /* malformed payload — skip */
          }
        }
      }
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.onDown("socket closed");
    };
  }

  private onDown(reason: string): void {
    const wasConnected = this.connected;
    this.connected = false;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.stopped) return;
    if (wasConnected || reason !== "socket closed") {
      logger.warn("chat disconnected", { reason, retryInMs: this.backoffMs });
    }
    this.emit("status", { connected: false, mode: "polling", error: reason });
    this.startPolling();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    const poll = async () => {
      try {
        const msgs = await getChatHistory(this.chatroomId);
        const now = Date.now();
        for (const m of msgs) this.handleRaw(m, now, true);
      } catch (e) {
        logger.debug("chat history poll failed", { cause: (e as Error).message });
      }
    };
    void poll();
    this.pollTimer = setInterval(poll, 3_000);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private handleRaw(d: RawHistoryMessage & Record<string, any>, now: number, fromHistory = false) {
    if (!d?.id || typeof d.content !== "string") return;
    if (d.type && d.type !== "message" && d.type !== "reply") return;
    if (this.seen.has(d.id)) return;
    this.seen.add(d.id);
    this.seenOrder.push(d.id);
    if (this.seenOrder.length > 5000) this.seen.delete(this.seenOrder.shift()!);

    const username = String(d.sender?.username ?? "");
    if (BOT_USERS.has(username.toLowerCase())) return;
    if (d.content.startsWith("!")) return; // bot commands

    // History messages carry a server timestamp; use it so polled messages
    // land at roughly the right second rather than all at poll time.
    let receivedAt = now;
    if (fromHistory && d.created_at) {
      const t = Date.parse(d.created_at);
      if (Number.isFinite(t)) receivedAt = Math.min(now, t + 1_000);
    }

    const { text, emotes } = parseEmotes(d.content);
    const badges: Array<{ type: string }> = d.sender?.identity?.badges ?? [];
    this.emit("message", {
      id: d.id,
      receivedAt,
      userId: Number(d.sender?.id ?? 0),
      username,
      content: text,
      emotes,
      isSubscriber: badges.some((b) => b.type === "subscriber"),
    });
  }
}
