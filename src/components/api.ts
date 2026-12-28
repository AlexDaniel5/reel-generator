import {
  CAPTION_NOTE_HEADER,
  type CaptionLook,
  type CaptionStyle,
  type ClipCategory,
  type ClipWords,
  type WordFix,
} from "@/types";
import type { ClipDto, JobDto, ProjectDetailDto } from "./types";

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
}

/** A failed request, with the HTTP status so callers can tell "gone" from "down". */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  let body: Envelope<T>;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    throw new ApiError(`Request failed (${res.status}).`, res.status);
  }
  if (!res.ok || !body.ok || body.data === undefined) {
    throw new ApiError(body.error?.message ?? `Request failed (${res.status}).`, res.status);
  }
  return body.data;
}

export interface PreviewInput {
  start: number;
  end: number;
  title: string;
  captionStyle: CaptionStyle;
  captionLook: CaptionLook;
  wordFixes?: WordFix[];
}

export const api = {
  createProject: (url: string, category?: ClipCategory) =>
    call<{ projectId: string; jobId: string }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ url, category }),
    }),

  getProject: (id: string) => call<ProjectDetailDto>(`/api/projects/${id}`),

  getJob: (id: string) => call<JobDto>(`/api/jobs/${id}`),

  generateClips: (
    projectId: string,
    suggestionIds: string[],
    captionStyle: CaptionStyle,
    captionLook: CaptionLook,
  ) =>
    call<{ clips: ClipDto[] }>(`/api/projects/${projectId}/clips`, {
      method: "POST",
      body: JSON.stringify({ suggestionIds, captionStyle, captionLook }),
    }),

  patchClip: (
    id: string,
    edit: Partial<PreviewInput>,
  ) =>
    call<ClipDto>(`/api/clips/${id}`, {
      method: "PATCH",
      body: JSON.stringify(edit),
    }),

  /** The words of a clip's captions, and which of them to check. */
  getClipWords: (id: string) => call<ClipWords>(`/api/clips/${id}/words`),

  /** A few seconds of a clip with these captions, as an mp4. */
  previewClip: async (projectId: string, input: PreviewInput, signal: AbortSignal) => {
    const res = await fetch(`/api/projects/${projectId}/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
    });
    if (res.ok) {
      const note = res.headers.get(CAPTION_NOTE_HEADER);
      return { video: await res.blob(), note: note ? decodeURIComponent(note) : null };
    }
    const body = (await res.json().catch(() => null)) as Envelope<never> | null;
    throw new ApiError(body?.error?.message ?? `Request failed (${res.status}).`, res.status);
  },

  rerenderClip: (id: string) =>
    call<{ id: string; status: string }>(`/api/clips/${id}/render`, { method: "POST" }),
};

export function mediaUrl(storagePath: string, download?: string): string {
  const base = `/api/media/${storagePath}`;
  return download ? `${base}?download=${encodeURIComponent(download)}` : base;
}
