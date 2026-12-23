import type { ProjectDetailDto } from "./types";

/**
 * The project on screen: its id plus the server's latest description of it.
 * They live in one value because they change together. What the page shows is
 * derived from this rather than tracked separately, so the page can't claim
 * something the server didn't say.
 */
export interface OpenProject {
  id: string;
  /** Null until the first response arrives. */
  data: ProjectDetailDto | null;
}

export type Phase = "idle" | "loading" | "analyzing" | "ready" | "failed";

export function phaseOf(open: OpenProject | null): Phase {
  if (!open) return "idle";
  if (!open.data) return "loading";
  // Use the project's own status, not the job's. The server reads the project row
  // before its related rows, so once it says "completed" or "failed" everything
  // else in this response (suggestions, error text) is at least as recent.
  const { status } = open.data;
  if (status === "completed") return "ready";
  if (status === "failed") return "failed";
  return "analyzing";
}

/** Whether anything on the server is still going to change by itself. */
export function needsPolling(open: OpenProject | null): boolean {
  const phase = phaseOf(open);
  if (phase === "loading" || phase === "analyzing") return true;
  return !!open?.data?.clips.some((c) => c.status === "queued" || c.status === "rendering");
}

/**
 * Accept a server response, unless it is about a project that is no longer open
 * (a slow reply for the previous video must not replace the current one).
 */
export function receive(open: OpenProject | null, data: ProjectDetailDto): OpenProject | null {
  return open && open.id === data.id ? { id: open.id, data } : open;
}

/** Lets only the newest request win when responses arrive out of order. */
export function latestOnly() {
  let started = 0;
  let applied = 0;
  return {
    begin: () => ++started,
    /** True if nothing newer has been applied yet. */
    accept(ticket: number): boolean {
      if (ticket <= applied) return false;
      applied = ticket;
      return true;
    },
  };
}

/** "3 ready", "1 of 3 ready": only finished clips count as rendered. */
export function clipSummary(clips: { status: string }[]): string {
  const ready = clips.filter((c) => c.status === "completed").length;
  return ready === clips.length ? `${ready} ready` : `${ready} of ${clips.length} ready`;
}
