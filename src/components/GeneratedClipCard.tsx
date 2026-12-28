"use client";

import { useRef, useState } from "react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { CaptionPreview } from "./CaptionPreview";
import { CaptionLookPicker, CaptionStylePicker } from "./CaptionStylePicker";
import { WordsEditor } from "./WordsEditor";
import { mediaUrl, type PreviewInput } from "./api";
import { cn } from "@/utils/cn";
import { formatTimecode } from "@/utils/format";
import { normalizeLook } from "@/lib/video/caption-look";
import { isCaptionStyle, type CaptionLook, type CaptionStyle, type WordFix } from "@/types";
import type { ClipDto } from "./types";

const STATUS_LABEL: Record<string, string> = {
  completed: "ready",
  rendering: "rendering",
  queued: "queued",
  failed: "failed",
};

const EXISTING_LABEL = { auto: "", keep: "keeps the video’s own", replace: "replaces the video’s own" };

function describeCaptions(style: string, { existing = "auto", ...look }: CaptionLook): string {
  return [style, ...Object.values(look), EXISTING_LABEL[existing]].filter(Boolean).join(" · ");
}

export function GeneratedClipCard({
  clip,
  projectId,
  durationSec,
  onSave,
  onRetry,
}: {
  clip: ClipDto;
  projectId: string;
  durationSec: number;
  onSave: (edit: PreviewInput) => Promise<void>;
  onRetry: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(clip.title);
  const [start, setStart] = useState(clip.start);
  const [end, setEnd] = useState(clip.end);
  const [style, setStyle] = useState<CaptionStyle>(
    isCaptionStyle(clip.captionStyle) ? clip.captionStyle : "classic",
  );
  const [look, setLook] = useState<CaptionLook>(clip.captionLook);
  const [fixes, setFixes] = useState<WordFix[]>(clip.wordFixes);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const path = `projects/${projectId}/clips/${clip.id}.mp4`;
  const src = `${mediaUrl(path)}?v=${encodeURIComponent(clip.updatedAt)}`;
  const ready = clip.status === "completed" && clip.hasVideo;

  /** Open the editor on the clip as it is now, not as it was when first shown. */
  function toggleEditor() {
    if (!editing) {
      setTitle(clip.title);
      setStart(clip.start);
      setEnd(clip.end);
      if (isCaptionStyle(clip.captionStyle)) setStyle(clip.captionStyle);
      setLook(clip.captionLook);
      setFixes(clip.wordFixes);
      setPreviewing(false);
      setLocalError(null);
    }
    setEditing((v) => !v);
  }

  const edit = {
    title,
    start,
    end,
    captionStyle: style,
    captionLook: normalizeLook(style, look),
    wordFixes: fixes,
  };

  const video = useRef<HTMLVideoElement>(null);
  const stopAt = useRef(Infinity);
  /** Play a moment of the reel, to hear what is said there. */
  function listen(from: number, to: number) {
    if (!video.current) return;
    stopAt.current = to;
    video.current.currentTime = from;
    void video.current.play().catch(() => {});
  }

  async function save() {
    setLocalError(null);
    if (end <= start) {
      setLocalError("End must come after start.");
      return;
    }
    setSaving(true);
    try {
      await onSave(edit);
      setEditing(false);
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div data-testid="clip-card" className="flex flex-col">
      {/* The clip itself is the hero. Capped width reads as a contact sheet. */}
      <div className="w-full max-w-[240px] overflow-hidden rounded-sm bg-ink">
        <div className="relative aspect-[9/16] w-full">
          {ready ? (
            <video
              data-testid="clip-video"
              key={src}
              ref={video}
              src={src}
              onTimeUpdate={(e) => {
                if (e.currentTarget.currentTime < stopAt.current) return;
                stopAt.current = Infinity;
                e.currentTarget.pause();
              }}
              controls
              playsInline
              className="h-full w-full"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-5 text-center">
              {clip.status === "failed" ? (
                <p className="text-[13px] text-primary-foreground/70">
                  {clip.error ?? "Render failed."}
                </p>
              ) : (
                <p className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-primary-foreground/60">
                  <span className="rec-dot inline-block h-1.5 w-1.5 rounded-full bg-primary" />
                  {STATUS_LABEL[clip.status] ?? "rendering"}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Metadata + actions */}
      <div className="mt-3 max-w-[240px]">
        <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
          <span data-testid="clip-timecode">
            {formatTimecode(clip.start)}-{formatTimecode(clip.end)}
          </span>
          <span
            data-testid="clip-status"
            className={cn(
              "flex items-center gap-1.5",
              clip.status === "failed" && "text-destructive",
            )}
          >
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                ready
                  ? "bg-primary"
                  : clip.status === "failed"
                    ? "bg-destructive"
                    : "bg-foreground/30",
              )}
            />
            {STATUS_LABEL[clip.status] ?? clip.status}
          </span>
        </div>

        <h4 data-testid="clip-title" className="mt-1.5 text-sm font-medium leading-snug">
          {clip.title}
        </h4>
        <p
          data-testid="clip-caption-style"
          className="mt-0.5 font-mono text-[11px] text-muted-foreground"
        >
          {clip.captionStyle === "none"
            ? "no captions"
            : describeCaptions(clip.captionStyle, clip.captionLook)}
        </p>
        {clip.note && (
          <p data-testid="clip-note" className="mt-1.5 text-[13px] leading-snug text-muted-foreground">
            {clip.note}
          </p>
        )}

        <div className="mt-2.5 flex items-center gap-4">
          {ready && (
            <a
              href={mediaUrl(path, clip.title || "clip")}
              className="text-[13px] font-medium text-primary underline decoration-primary/40 decoration-1 underline-offset-4 hover:decoration-primary"
            >
              Download
            </a>
          )}
          {clip.status === "failed" && (
            <button
              onClick={onRetry}
              className="text-[13px] font-medium text-foreground underline decoration-foreground/30 decoration-1 underline-offset-4 hover:decoration-foreground"
            >
              Retry
            </button>
          )}
          {(ready || clip.status === "failed") && (
            <button
              onClick={toggleEditor}
              className="text-[13px] text-muted-foreground underline decoration-transparent underline-offset-4 hover:text-foreground hover:decoration-foreground/40"
            >
              {editing ? "Close" : "Edit"}
            </button>
          )}
        </div>
      </div>

      {editing && (
        <div className="mt-4 flex max-w-[300px] flex-col gap-3 border-t border-border pt-4">
          <div>
            <Label htmlFor={`title-${clip.id}`}>Title</Label>
            <Input
              id={`title-${clip.id}`}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1.5 h-9 text-sm"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor={`start-${clip.id}`}>Start · s</Label>
              <Input
                id={`start-${clip.id}`}
                type="number"
                step="0.1"
                min={0}
                max={durationSec}
                value={start}
                onChange={(e) => setStart(Number(e.target.value))}
                className="mt-1.5 h-9 font-mono text-sm"
              />
            </div>
            <div>
              <Label htmlFor={`end-${clip.id}`}>End · s</Label>
              <Input
                id={`end-${clip.id}`}
                type="number"
                step="0.1"
                min={0}
                max={durationSec}
                value={end}
                onChange={(e) => setEnd(Number(e.target.value))}
                className="mt-1.5 h-9 font-mono text-sm"
              />
            </div>
          </div>
          <div>
            <Label>Caption style</Label>
            <div className="mt-1.5">
              <CaptionStylePicker value={style} onChange={setStyle} compact />
            </div>
          </div>
          <CaptionLookPicker style={style} value={look} onChange={setLook} compact />
          {ready && clip.captionStyle !== "none" && style !== "none" && (
            <WordsEditor clipId={clip.id} fixes={fixes} onChange={setFixes} onListen={listen} />
          )}
          {previewing && end > start && <CaptionPreview projectId={projectId} input={edit} />}
          {localError && <p className="text-[13px] text-destructive">{localError}</p>}
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={save} disabled={saving}>
              {saving ? "Re-rendering…" : "Save & re-render"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPreviewing((v) => !v)}>
              {previewing ? "Hide preview" : "Preview"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
