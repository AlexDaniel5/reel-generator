import { prisma } from "@/lib/db";
import { errors } from "@/lib/errors";
import { reviewOf, subtitlesFor } from "@/lib/jobs/clip-subtitles";
import { startRender } from "@/lib/jobs/manager";
import { createLimiter } from "@/lib/jobs/limiter";
import { readFixes, storeFixes } from "@/lib/transcription/fixes";
import { readLook, storeLook } from "@/lib/video/caption-look";
import { isCaptionStyle, type CaptionLook, type CaptionStyle, type WordFix } from "@/types";

/** Shape a GeneratedClip row into the UI DTO. */
export function clipDto(c: {
  id: string;
  suggestionId: string | null;
  title: string;
  startSec: number;
  endSec: number;
  captionStyle: string;
  captionLook: string | null;
  wordFixes: string | null;
  status: string;
  error: string | null;
  note: string | null;
  storagePath: string | null;
  updatedAt: Date;
}) {
  return {
    id: c.id,
    suggestionId: c.suggestionId,
    title: c.title,
    start: c.startSec,
    end: c.endSec,
    captionStyle: c.captionStyle,
    captionLook: isCaptionStyle(c.captionStyle) ? readLook(c.captionStyle, c.captionLook) : {},
    wordFixes: readFixes(c.wordFixes),
    status: c.status,
    error: c.error,
    note: c.status === "completed" ? c.note : null,
    hasVideo: !!c.storagePath,
    updatedAt: c.updatedAt.toISOString(),
  };
}

// One at a time, so two quick clicks can't both conclude that no clip exists yet.
const oneAtATime = createLimiter(1);

/**
 * Create clips from selected suggestions and start rendering each. Asking again
 * for a clip that already exists unchanged (same cut, title and captions)
 * returns that clip instead of rendering an identical copy; if its render had
 * failed, it is retried.
 */
export function generateClipsFromSuggestions(
  projectId: string,
  suggestionIds: string[],
  captionStyle: CaptionStyle,
  look: CaptionLook = {},
) {
  return oneAtATime(() => generateClips(projectId, suggestionIds, captionStyle, look));
}

async function generateClips(
  projectId: string,
  suggestionIds: string[],
  captionStyle: CaptionStyle,
  look: CaptionLook,
) {
  const captionLook = storeLook(captionStyle, look);
  const suggestions = await prisma.clipSuggestion.findMany({
    where: { projectId, id: { in: suggestionIds } },
  });
  if (suggestions.length === 0) throw errors.validation("No matching clips to generate.");

  const created = [];
  for (const s of suggestions) {
    const existing = await prisma.generatedClip.findFirst({
      where: {
        suggestionId: s.id,
        title: s.title,
        startSec: s.startSec,
        endSec: s.endSec,
        captionStyle,
        captionLook,
      },
    });
    if (existing) {
      created.push(existing.status === "failed" ? await requeueClip(existing.id) : clipDto(existing));
      continue;
    }
    const clip = await prisma.generatedClip.create({
      data: {
        projectId,
        suggestionId: s.id,
        title: s.title,
        startSec: s.startSec,
        endSec: s.endSec,
        captionStyle,
        captionLook,
        status: "queued",
      },
    });
    startRender(clip.id);
    created.push(clipDto(clip));
  }
  return created;
}

/** Render a clip again as it is, e.g. after a failure. */
export async function requeueClip(clipId: string) {
  const clip = await prisma.generatedClip.findUnique({ where: { id: clipId } });
  if (!clip) throw errors.notFound("Clip not found.");
  const queued = await prisma.generatedClip.update({
    where: { id: clipId },
    data: { status: "queued", error: null },
  });
  startRender(clipId);
  return clipDto(queued);
}

export async function getClip(clipId: string) {
  const clip = await prisma.generatedClip.findUnique({ where: { id: clipId } });
  if (!clip) throw errors.notFound("Clip not found.");
  return clipDto(clip);
}

/** The words of a clip's captions, for somebody to check. Doesn't listen to it again if it was rendered. */
export async function getClipWords(clipId: string) {
  const clip = await prisma.generatedClip.findUnique({ where: { id: clipId } });
  if (!clip) throw errors.notFound("Clip not found.");
  const fixes = readFixes(clip.wordFixes);
  return reviewOf(await subtitlesFor(clip, fixes), fixes);
}

export interface ClipEdit {
  title?: string;
  start?: number;
  end?: number;
  captionStyle?: string;
  /** Replaces all adjustments. Left out, they stay as they are. */
  captionLook?: CaptionLook;
  /** Replaces all corrections. Left out, they stay as they are. */
  wordFixes?: WordFix[];
}

/**
 * Apply user edits to a clip and re-render it. Validates timestamps against the
 * source video duration.
 */
export async function editAndRerenderClip(clipId: string, edit: ClipEdit) {
  const clip = await prisma.generatedClip.findUnique({ where: { id: clipId } });
  if (!clip) throw errors.notFound("Clip not found.");

  const source = await prisma.sourceVideo.findUnique({
    where: { projectId: clip.projectId },
  });

  const start = edit.start ?? clip.startSec;
  const end = edit.end ?? clip.endSec;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw errors.invalidTimestamps();
  }
  if (start < 0) throw errors.invalidTimestamps("Start time cannot be negative.");
  if (source && source.durationSec > 0 && end > source.durationSec + 0.5) {
    throw errors.invalidTimestamps("End time is beyond the end of the video.");
  }

  let captionStyle = clip.captionStyle;
  if (edit.captionStyle !== undefined) {
    if (!isCaptionStyle(edit.captionStyle)) {
      throw errors.validation("Unknown caption style.");
    }
    captionStyle = edit.captionStyle;
  }

  const captionLook = isCaptionStyle(captionStyle)
    ? storeLook(captionStyle, edit.captionLook ?? readLook(captionStyle, clip.captionLook))
    : null;

  const wordFixes = edit.wordFixes ? storeFixes(edit.wordFixes) : clip.wordFixes;
  const title = edit.title !== undefined ? edit.title.slice(0, 200) : clip.title;

  const updated = await prisma.generatedClip.update({
    where: { id: clipId },
    data: { title, startSec: start, endSec: end, captionStyle, captionLook, wordFixes, status: "queued", error: null },
  });

  startRender(updated.id);
  return clipDto(updated);
}
