"use client";

import { useEffect, useState } from "react";
import { api, type PreviewInput } from "./api";

/** Wait for the choices to settle before rendering them. */
const SETTLE_MS = 350;

/**
 * The opening seconds of a clip, rendered with the current choices, in a loop.
 * Renders again whenever they change; the previous one stays up meanwhile.
 */
export function CaptionPreview({ projectId, input }: { projectId: string; input: PreviewInput }) {
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const wanted = JSON.stringify(input);

  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    const timer = setTimeout(async () => {
      try {
        const { video, note } = await api.previewClip(projectId, JSON.parse(wanted) as PreviewInput, abort.signal);
        if (abort.signal.aborted) return;
        setUrl(URL.createObjectURL(video));
        setNote(note);
        setError(null);
        setBusy(false);
      } catch (e) {
        if (abort.signal.aborted) return;
        setError(e instanceof Error ? e.message : "The preview could not be rendered.");
        setBusy(false);
      }
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [projectId, wanted]);

  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  return (
    <div data-testid="caption-preview" data-busy={busy} className="w-full max-w-[240px]">
      <div className="relative aspect-[9/16] w-full overflow-hidden rounded-sm bg-ink">
        {url && (
          <video key={url} src={url} autoPlay loop muted playsInline controls className="h-full w-full" />
        )}
        {(busy || error) && (
          <div className="absolute inset-x-0 top-0 bg-ink px-3 py-2">
            {busy ? (
              <p className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-primary-foreground/70">
                <span className="rec-dot inline-block h-1.5 w-1.5 rounded-full bg-primary" />
                rendering preview
              </p>
            ) : (
              <p className="text-[13px] text-primary-foreground/80">{error}</p>
            )}
          </div>
        )}
      </div>
      {note && !busy && !error && (
        <p data-testid="preview-note" className="mt-2 text-[13px] leading-snug text-muted-foreground">
          {note}
        </p>
      )}
    </div>
  );
}
