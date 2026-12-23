"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { mediaUrl } from "./api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { cn } from "@/utils/cn";

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { message: string };
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json" }, cache: "no-store" });
  const body = (await res.json().catch(() => ({ ok: false }))) as Envelope<T>;
  if (!res.ok || !body.ok || body.data === undefined) throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  return body.data;
}

interface Stats {
  state?: string;
  viewers?: number;
  chatRate?: number;
  chatBaseline?: number;
  excitement?: number;
  warmupLeftSec?: number;
  bufferedSec?: number;
  latencySec?: number | null;
  chatConnected?: boolean;
  momentsDetected?: number;
  clipsSaved?: number;
  audioDb?: number | null;
  lagSec?: number;
  threshold?: number;
  category?: string | null;
  lastError?: string | null;
}

interface SessionSummary {
  id: string;
  channel: string;
  streamTitle: string | null;
  status: string;
  alive: boolean;
  startedAt: string;
  endedAt: string | null;
  stats: Stats | null;
  clipCount: number;
}

interface LiveClip {
  id: string;
  kind: string;
  title: string;
  reason: string;
  score: number;
  peakAt: string;
  durationSec: number;
  signals: Record<string, unknown>;
  chatSample: string[];
  status: string;
  error: string | null;
  storagePath: string | null;
  thumbPath: string | null;
  verticalPath: string | null;
  verticalStatus: string | null;
  starred: boolean;
}

interface SessionDetail extends SessionSummary {
  clips: LiveClip[];
  error: string | null;
}

const KIND_LABEL: Record<string, string> = {
  funny: "funny",
  hype: "hype",
  shock: "shock",
  cringe: "cringe",
  sad: "rough",
  reaction: "reaction",
};

function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function Meter({ value, threshold }: { value: number; threshold?: number }) {
  return (
    <div className="relative h-2 w-full overflow-hidden rounded-sm bg-muted">
      <div
        className={cn("h-full transition-[width] duration-700", value >= (threshold ?? 101) ? "bg-primary" : "bg-foreground/50")}
        style={{ width: `${Math.max(2, Math.min(100, value))}%` }}
      />
      {threshold ? <div className="absolute top-0 h-full w-px bg-primary" style={{ left: `${threshold}%` }} /> : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="kicker">{label}</div>
      <div className="mt-0.5 font-mono text-sm">{value}</div>
    </div>
  );
}

export function LiveClipper() {
  const [channel, setChannel] = useState("kick.com/xqc");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "starred">("all");
  const [sort, setSort] = useState<"newest" | "best">("newest");

  const loadSessions = useCallback(async () => {
    try {
      const s = await call<SessionSummary[]>("/api/live/sessions");
      setSessions(s);
      setActiveId((cur) => cur ?? s.find((x) => x.alive)?.id ?? s[0]?.id ?? null);
    } catch {
      /* transient */
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    try {
      setDetail(await call<SessionDetail>(`/api/live/sessions/${id}`));
    } catch {
      /* transient */
    }
  }, []);

  useEffect(() => {
    void loadSessions();
    const iv = setInterval(() => void loadSessions(), 5000);
    return () => clearInterval(iv);
  }, [loadSessions]);

  useEffect(() => {
    if (!activeId) return;
    void loadDetail(activeId);
    const iv = setInterval(() => void loadDetail(activeId), 3000);
    return () => clearInterval(iv);
  }, [activeId, loadDetail]);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ sessionId: string }>("/api/live/sessions", {
        method: "POST",
        body: JSON.stringify({ channel }),
      });
      setActiveId(r.sessionId);
      await loadSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the monitor.");
    } finally {
      setBusy(false);
    }
  }

  async function stop(id: string) {
    setBusy(true);
    try {
      await call(`/api/live/sessions/${id}`, { method: "DELETE" });
      await loadSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not stop the monitor.");
    } finally {
      setBusy(false);
    }
  }

  async function clipAction(id: string, action: "star" | "unstar" | "vertical" | "delete") {
    try {
      if (action === "vertical") await call(`/api/live/clips/${id}/vertical`, { method: "POST" });
      else if (action === "delete") await call(`/api/live/clips/${id}`, { method: "DELETE" });
      else await call(`/api/live/clips/${id}`, { method: "PATCH", body: JSON.stringify({ starred: action === "star" }) });
      if (activeId) await loadDetail(activeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed.");
    }
  }

  const st = detail?.stats ?? null;
  const clips = useMemo(
    () =>
      (detail?.clips ?? [])
        .filter((c) => filter === "all" || c.starred)
        .sort((a, b) => (sort === "best" ? b.score - a.score : Date.parse(b.peakAt) - Date.parse(a.peakAt))),
    [detail, filter, sort],
  );
  const running = sessions.find((s) => s.alive);

  return (
    <div>
      <section className="mt-10 max-w-2xl">
        <label htmlFor="live-channel" className="kicker">
          Kick channel
        </label>
        <div className="mt-2 flex gap-2">
          <Input
            id="live-channel"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            placeholder="kick.com/xqc"
            disabled={busy}
          />
          {running && detail?.id === running.id && running.status !== "stopping" ? (
            <Button variant="secondary" className="h-11" onClick={() => stop(running.id)} disabled={busy}>
              Stop {running.channel}
            </Button>
          ) : (
            <Button className="h-11" onClick={start} disabled={busy || !channel.trim()}>
              {busy ? "Starting…" : "Start monitoring"}
            </Button>
          )}
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          Records the stream into a rolling buffer, follows chat, and clips moments where the audience
          erupts — laughing, hype, disbelief — with context before and after.
        </p>
      </section>

      {error && (
        <div className="mt-6 max-w-2xl border-l-2 border-destructive bg-destructive/[0.05] py-2.5 pl-4 pr-3 text-sm">
          {error}
        </div>
      )}

      {sessions.length > 0 && (
        <section className="mt-10">
          <div className="mb-3 flex items-baseline justify-between border-b border-border pb-2">
            <h2 className="flex items-baseline gap-3 text-[17px] font-semibold tracking-tight">
              <span className="font-mono text-xs font-normal text-primary">01</span>
              Sessions
            </h2>
          </div>
          <div className="flex flex-wrap gap-2">
            {sessions.slice(0, 8).map((s) => (
              <button
                key={s.id}
                onClick={() => setActiveId(s.id)}
                className={cn(
                  "rounded-sm border px-3 py-1.5 text-left font-mono text-[11px]",
                  s.id === activeId ? "border-foreground/60 bg-card" : "border-border text-muted-foreground hover:border-foreground/30",
                )}
              >
                <span className={cn("mr-1.5 inline-block h-1.5 w-1.5 rounded-full", s.alive ? "bg-primary" : "bg-muted-foreground/50")} />
                {s.channel} · {new Date(s.startedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · {s.clipCount} clips
              </button>
            ))}
          </div>
        </section>
      )}

      {detail && (
        <section className="mt-10">
          <div className="mb-5 flex items-baseline justify-between gap-4 border-b border-border pb-2">
            <h2 className="flex items-baseline gap-3 text-[17px] font-semibold tracking-tight">
              <span className="font-mono text-xs font-normal text-primary">02</span>
              Monitor
            </h2>
            <Badge variant={detail.alive ? "success" : "secondary"}>{detail.alive ? st?.state ?? detail.status : detail.status}</Badge>
          </div>
          {detail.streamTitle && <p className="mb-4 line-clamp-2 text-sm text-muted-foreground">{detail.streamTitle}</p>}
          {st && detail.alive ? (
            <>
              <div className="mb-2 flex items-baseline justify-between">
                <span className="kicker">Excitement now</span>
                <span className="font-mono text-xs">
                  {st.warmupLeftSec
                    ? `learning this chat's baseline · ${st.warmupLeftSec}s left`
                    : `${st.excitement ?? 0} / trigger ${st.threshold ?? "—"}`}
                </span>
              </div>
              <Meter value={st.warmupLeftSec ? 0 : st.excitement ?? 0} threshold={st.threshold} />
              <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-8">
                <Stat label="viewers" value={(st.viewers ?? 0).toLocaleString()} />
                <Stat label="chat msg/s" value={`${st.chatRate ?? 0}`} />
                <Stat label="chatters/s base" value={`${st.chatBaseline ?? 0}`} />
                <Stat label="chat" value={st.chatConnected ? "connected" : "polling"} />
                <Stat label="buffer" value={`${st.bufferedSec ?? 0}s`} />
                <Stat label="latency" value={st.latencySec != null ? `${st.latencySec}s` : "—"} />
                <Stat label="chat lag" value={st.lagSec != null ? `${st.lagSec}s` : "—"} />
                <Stat label="moments" value={`${st.momentsDetected ?? 0} → ${st.clipsSaved ?? 0} clips`} />
              </div>
              {st.lastError && <p className="mt-3 font-mono text-[11px] text-muted-foreground">last issue: {st.lastError}</p>}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {detail.alive ? "Waiting for the first heartbeat…" : "This session isn't running. Clips it saved are below."}
            </p>
          )}
        </section>
      )}

      {detail && (
        <section className="mt-14">
          <div className="mb-6 flex items-baseline justify-between gap-4 border-b border-border pb-2">
            <h2 className="flex items-baseline gap-3 text-[17px] font-semibold tracking-tight">
              <span className="font-mono text-xs font-normal text-primary">03</span>
              Clips
            </h2>
            <div className="flex gap-3 font-mono text-[11px] uppercase tracking-wider">
              {(["newest", "best"] as const).map((f) => (
                <button key={f} onClick={() => setSort(f)} className={f === sort ? "text-foreground" : "text-muted-foreground"}>
                  {f}
                </button>
              ))}
              <span className="text-border">|</span>
              {(["all", "starred"] as const).map((f) => (
                <button key={f} onClick={() => setFilter(f)} className={f === filter ? "text-foreground" : "text-muted-foreground"}>
                  {f}
                </button>
              ))}
            </div>
          </div>
          {clips.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No clips yet. The detector learns this chat&apos;s normal pace for a couple of minutes, then
              clips when the audience reacts well above it.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
              {clips.map((c) => (
                <ClipCard key={c.id} clip={c} onAction={(a) => clipAction(c.id, a)} />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function ClipCard({ clip, onAction }: { clip: LiveClip; onAction: (a: "star" | "unstar" | "vertical" | "delete") => void }) {
  const [showChat, setShowChat] = useState(false);
  const emotes = (clip.signals.topEmotes as Array<{ name: string; count: number }> | undefined) ?? [];
  return (
    <article>
      <div className="overflow-hidden rounded-sm bg-ink">
        {clip.status === "ready" && clip.storagePath ? (
          <video
            src={mediaUrl(clip.storagePath)}
            poster={clip.thumbPath ? mediaUrl(clip.thumbPath) : undefined}
            controls
            preload="none"
            playsInline
            className="aspect-video w-full"
          />
        ) : (
          <div className="flex aspect-video items-center justify-center font-mono text-[11px] uppercase tracking-wider text-white/60">
            {clip.status === "failed" ? `failed: ${clip.error ?? ""}` : "cutting…"}
          </div>
        )}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
        <span>
          {timeOf(clip.peakAt)} · {Math.round(clip.durationSec)}s · {KIND_LABEL[clip.kind] ?? clip.kind}
        </span>
        <span className="text-foreground">score {clip.score}</span>
      </div>
      <h3 className="mt-1.5 text-[15px] font-medium leading-snug tracking-tight">{clip.title}</h3>
      <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">{clip.reason}</p>
      {emotes.length > 0 && (
        <p className="mt-1 font-mono text-[11px] text-muted-foreground">
          {emotes.map((e) => `${e.name}×${e.count}`).join("  ")}
        </p>
      )}
      {clip.chatSample.length > 0 && (
        <button onClick={() => setShowChat((v) => !v)} className="mt-2 font-mono text-[11px] uppercase tracking-wider text-muted-foreground hover:text-foreground">
          {showChat ? "hide chat" : "show chat"}
        </button>
      )}
      {showChat && (
        <ul className="mt-1 space-y-0.5 border-l border-border pl-3 text-[12px] text-muted-foreground">
          {clip.chatSample.map((m, i) => (
            <li key={i} className="truncate">
              {m}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        {clip.storagePath && clip.status === "ready" && (
          <a className="text-[13px] underline decoration-foreground/30 underline-offset-4" href={mediaUrl(clip.storagePath, clip.title)}>
            Download
          </a>
        )}
        {clip.status === "ready" &&
          (clip.verticalPath && clip.verticalStatus === "ready" ? (
            <a className="text-[13px] underline decoration-foreground/30 underline-offset-4" href={mediaUrl(clip.verticalPath, `${clip.title}-9x16`)}>
              Download 9:16
            </a>
          ) : (
            <button
              className="text-[13px] underline decoration-foreground/30 underline-offset-4 disabled:opacity-50"
              disabled={clip.verticalStatus === "rendering"}
              onClick={() => onAction("vertical")}
            >
              {clip.verticalStatus === "rendering" ? "Rendering 9:16…" : clip.verticalStatus === "failed" ? "Retry 9:16" : "Make 9:16 reel"}
            </button>
          ))}
        <button className="text-[13px] text-muted-foreground hover:text-foreground" onClick={() => onAction(clip.starred ? "unstar" : "star")}>
          {clip.starred ? "★ starred" : "☆ star"}
        </button>
        <button className="text-[13px] text-muted-foreground hover:text-destructive" onClick={() => onAction("delete")}>
          Delete
        </button>
      </div>
    </article>
  );
}
