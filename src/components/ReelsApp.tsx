"use client";

import { useEffect, useRef, useState } from "react";
import { api, mediaUrl, type PreviewInput } from "./api";
import { clipSummary, phaseOf } from "./project-state";
import { useProject } from "./useProject";
import { UrlForm } from "./UrlForm";
import { JobProgress } from "./JobProgress";
import { RejectedMoments, SuggestionRow } from "./SuggestionCard";
import { GeneratedClipCard } from "./GeneratedClipCard";
import { CaptionPreview } from "./CaptionPreview";
import { CaptionLookPicker, CaptionStylePicker } from "./CaptionStylePicker";
import { Button } from "./ui/button";
import { LiveClipper } from "./LiveClipper";
import { formatDuration } from "@/utils/format";
import { normalizeLook } from "@/lib/video/caption-look";
import type { CaptionLook, CaptionStyle, ClipCategory } from "@/types";

/** Numbered section header with a hairline rule; the index hangs left on wide screens. */
function SectionHead({
  index,
  title,
  meta,
}: {
  index: string;
  title: string;
  meta?: string;
}) {
  return (
    <div className="mb-6 flex items-baseline justify-between gap-4 border-b border-border pb-2">
      <h2 className="flex items-baseline gap-3 text-[17px] font-semibold tracking-tight">
        <span className="font-mono text-xs font-normal text-primary">{index}</span>
        <span>{title}</span>
      </h2>
      {meta ? <div className="kicker shrink-0">{meta}</div> : null}
    </div>
  );
}

export function ReelsApp({ defaultCaptionStyle }: { defaultCaptionStyle: CaptionStyle }) {
  const { open, openProject, refresh, connectionLost } = useProject();
  const [submitting, setSubmitting] = useState(false);
  /** A problem with something the user just did; analysis errors come from the server. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(defaultCaptionStyle);
  const [captionLook, setCaptionLook] = useState<CaptionLook>({});
  const [adjusting, setAdjusting] = useState(false);
  const adjustPanel = useRef<HTMLDivElement>(null);
  const [busyGenerate, setBusyGenerate] = useState(false);
  const [mode, setMode] = useState<"live" | "vod">("live");

  const project = open?.data ?? null;
  const projectId = open?.id ?? null;

  // A project restored from the URL belongs to the other tab; show it.
  useEffect(() => {
    if (projectId) setMode("vod");
  }, [projectId]);
  // The panel opens under the list, which can be longer than the window.
  useEffect(() => {
    if (adjusting) adjustPanel.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [adjusting]);
  const phase = phaseOf(open);
  const working = submitting || phase === "analyzing" || phase === "loading";
  const error =
    actionError ??
    (phase === "failed" ? (project?.error ?? "Analysis failed.") : null) ??
    (connectionLost ? "Lost contact with the server. Still trying…" : null);

  async function onAnalyze(url: string, category: ClipCategory) {
    setActionError(null);
    setSubmitting(true);
    try {
      const { projectId: id } = await api.createProject(url, category);
      setSelected(new Set());
      openProject(id);
    } catch (e) {
      // Nothing was started, so whatever was open stays open.
      setActionError(e instanceof Error ? e.message : "Could not start analysis.");
    } finally {
      setSubmitting(false);
    }
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function generate(ids: string[]) {
    if (!projectId || ids.length === 0) return;
    setBusyGenerate(true);
    setActionError(null);
    try {
      await api.generateClips(projectId, ids, captionStyle, normalizeLook(captionStyle, captionLook));
      setSelected(new Set());
      await refresh(projectId);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not generate clips.");
    } finally {
      setBusyGenerate(false);
    }
  }

  async function saveClip(
    clipId: string,
    edit: PreviewInput,
  ) {
    if (!projectId) return;
    await api.patchClip(clipId, edit);
    await refresh(projectId);
  }

  async function retryClip(clipId: string) {
    if (!projectId) return;
    setActionError(null);
    try {
      await api.rerenderClip(clipId);
      await refresh(projectId);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not retry the clip.");
    }
  }

  function reset() {
    openProject(null);
    setSelected(new Set());
    setActionError(null);
  }

  const durationSec = project?.sourceVideo?.durationSec ?? 0;
  const recommended = project?.suggestions.filter((s) => !s.rejected) ?? [];
  /** What the caption preview shows: the first clip picked, or else the first there is. */
  const example = recommended.find((s) => selected.has(s.id)) ?? recommended[0];

  return (
    <main className="mx-auto max-w-[60rem] px-5 pb-24 pt-12 sm:px-8 sm:pt-16">
      {/* Masthead - left aligned, deliberately asymmetric */}
      <header className="flex flex-col gap-6 border-b border-border pb-10 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-xl">
          <p className="kicker">Reels Generator</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight sm:text-[2.1rem]">
            {mode === "live"
              ? "Clip the moments a live audience loses it over."
              : "Cut a long video into clips people actually watch."}
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-muted-foreground">
            {mode === "live"
              ? "Point it at a live Kick stream. It watches the footage and the chat together, detects entertainment peaks, and saves well-timed clips automatically."
              : "Paste a YouTube link. It transcribes the video, finds the moments worth posting, and reframes them to vertical 9:16 with captions."}
          </p>
          <nav className="mt-5 flex gap-5 font-mono text-[11px] uppercase tracking-wider">
            {([
              ["live", "Live clipper"],
              ["vod", "Video → reels"],
            ] as const).map(([m, label]) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={
                  mode === m
                    ? "border-b border-primary pb-0.5 text-foreground"
                    : "pb-0.5 text-muted-foreground hover:text-foreground"
                }
              >
                {label}
              </button>
            ))}
          </nav>
        </div>
        <div className="shrink-0 font-mono text-[11px] leading-relaxed text-muted-foreground sm:text-right">
          <div>9:16 · 1080×1920</div>
          <div>h.264 / aac · mp4</div>
        </div>
      </header>

      {mode === "live" && <LiveClipper />}

      {mode === "vod" && (
      <>
      {/* Intake - the primary action, given room to breathe (no card) */}
      <section className="mt-10 max-w-2xl">
        <label htmlFor="yt-url" className="kicker">
          YouTube URL
        </label>
        <div className="mt-2">
          <UrlForm onSubmit={onAnalyze} disabled={working} />
        </div>
        {!working && (open || actionError) && (
          <button
            onClick={reset}
            className="mt-3 font-mono text-[11px] uppercase tracking-wider text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground"
          >
            Start over
          </button>
        )}
      </section>

      {error && (
        <div
          data-testid="error-banner"
          className="mt-8 max-w-2xl border-l-2 border-destructive bg-destructive/[0.05] py-2.5 pl-4 pr-3 text-sm text-foreground"
        >
          {error}
        </div>
      )}

      {(submitting || phase === "analyzing") && (
        <section className="mt-8 max-w-2xl">
          <JobProgress job={submitting ? null : (project?.job ?? null)} />
        </section>
      )}

      {/* 01 - Source */}
      {(phase === "ready" || phase === "analyzing") && project?.sourceVideo && (
        <section className="mt-16">
          <SectionHead index="01" title="Source" />
          <div className="flex flex-col gap-6 sm:flex-row sm:items-start">
            <div className="w-full overflow-hidden rounded-sm bg-ink sm:w-[300px] sm:shrink-0">
              <video
                src={mediaUrl(project.sourceVideo.storagePath)}
                controls
                playsInline
                className="aspect-video w-full"
              />
            </div>
            <div className="pt-1">
              <h3 className="text-lg font-medium tracking-tight">
                {project.title ?? "Untitled source"}
              </h3>
              <dl className="mt-3 space-y-1 font-mono text-xs text-muted-foreground">
                <div>
                  <span className="text-foreground/50">runtime </span>
                  {formatDuration(durationSec)}
                </div>
                <div>
                  <span className="text-foreground/50">frame </span>
                  {project.sourceVideo.width}×{project.sourceVideo.height}
                </div>
              </dl>
            </div>
          </div>
        </section>
      )}

      {/* 02 - Suggested clips */}
      {phase === "ready" && project && (
        <section className="mt-16">
          <SectionHead
            index="02"
            title="Suggested clips"
            meta={
              recommended.length > 0
                ? `${recommended.length} found`
                : undefined
            }
          />

          {recommended.length === 0 ? (
            <p className="max-w-prose text-sm text-muted-foreground">
              {project.category === "talking"
                ? "Nothing in this video reads as a strong, self-contained short. Try a more conversational or advice-driven video."
                : "Nothing in this video is worth posting."}
            </p>
          ) : (
            <>
              <ol className="border-t border-border">
                {recommended.map((s, i) => (
                  <SuggestionRow
                    key={s.id}
                    suggestion={s}
                    index={i}
                    selected={selected.has(s.id)}
                    onToggle={() => toggle(s.id)}
                    onGenerate={() => generate([s.id])}
                    generating={busyGenerate}
                  />
                ))}
              </ol>

              {adjusting && example && projectId && (
                <div
                  ref={adjustPanel}
                  data-testid="caption-panel"
                  className="mt-8 flex flex-col gap-8 sm:flex-row sm:justify-between"
                >
                  <div>
                    <h3 className="text-[15px] font-medium">Captions</h3>
                    <p className="mb-5 mt-1 max-w-prose text-[13px] text-muted-foreground">
                      Applies to every clip you generate next. Previewing “{example.title}”.
                    </p>
                    <CaptionLookPicker style={captionStyle} value={captionLook} onChange={setCaptionLook} />
                  </div>
                  <CaptionPreview
                    projectId={projectId}
                    input={{
                      start: example.start,
                      end: example.end,
                      title: example.title,
                      captionStyle,
                      captionLook: normalizeLook(captionStyle, captionLook),
                    }}
                  />
                </div>
              )}

              {/* Action bar - flat, opaque, functional (no glass) */}
              <div className="sticky bottom-0 -mx-5 mt-4 flex flex-col gap-3 border-t border-border bg-background px-5 py-3 sm:-mx-8 sm:flex-row sm:items-center sm:justify-between sm:px-8">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className="kicker">Captions</span>
                  <CaptionStylePicker value={captionStyle} onChange={setCaptionStyle} />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={adjusting}
                    onClick={() => setAdjusting((v) => !v)}
                  >
                    {adjusting ? "Close preview" : "Adjust & preview"}
                  </Button>
                </div>
                <Button
                  onClick={() => generate([...selected])}
                  disabled={selected.size === 0 || busyGenerate}
                >
                  {busyGenerate
                    ? "Generating…"
                    : `Generate selected${selected.size ? ` (${selected.size})` : ""}`}
                </Button>
              </div>
            </>
          )}
          <RejectedMoments moments={project.suggestions.filter((s) => s.rejected)} />
        </section>
      )}

      {/* 03 - Your clips (contact sheet) */}
      {project && project.clips.length > 0 && (
        <section className="mt-16">
          <SectionHead index="03" title="Your clips" meta={clipSummary(project.clips)} />
          <div className="grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
            {project.clips.map((c) => (
              <GeneratedClipCard
                key={c.id}
                clip={c}
                projectId={project.id}
                durationSec={durationSec}
                onSave={(edit) => saveClip(c.id, edit)}
                onRetry={() => retryClip(c.id)}
              />
            ))}
          </div>
        </section>
      )}

      </>
      )}

      <footer className="mt-20 border-t border-border pt-6 font-mono text-[11px] text-muted-foreground">
        Live clipper: Kick streams · chat + audio peak detection. Video → reels: providers set in .env.
      </footer>
    </main>
  );
}
