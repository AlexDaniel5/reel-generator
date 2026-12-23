"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { latestOnly, needsPolling, receive, type OpenProject } from "./project-state";

const POLL_MS = 1800;
const FAILURES_BEFORE_WARNING = 3;

/** Mirror the open project into `?project=<id>` so a reload restores it. */
function setProjectParam(id: string | null) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("project", id);
  else url.searchParams.delete("project");
  window.history.replaceState(null, "", url);
}

/**
 * The open project, kept in step with the server: loads it, polls while work is
 * in progress, and stops when nothing will change on its own.
 */
export function useProject() {
  const [open, setOpen] = useState<OpenProject | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const order = useRef(latestOnly());

  const openProject = useCallback((id: string | null) => {
    setProjectParam(id);
    setConnectionLost(false);
    setOpen(id ? { id, data: null } : null);
  }, []);

  const refresh = useCallback(async (id: string) => {
    const ticket = order.current.begin();
    const data = await api.getProject(id);
    if (order.current.accept(ticket)) setOpen((cur) => receive(cur, data));
  }, []);

  // Restore the project named in the URL (e.g. after a reload).
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("project");
    if (id) setOpen({ id, data: null });
  }, []);

  const id = open?.id ?? null;
  const loaded = !!open?.data;
  const polling = needsPolling(open);

  useEffect(() => {
    if (!id || !polling) return;
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;

    // Each request waits for the previous one, so a slow server never gets a
    // pile of overlapping polls.
    const poll = async () => {
      try {
        await refresh(id);
        failures = 0;
        if (!stopped) setConnectionLost(false);
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.status === 404) {
          openProject(null); // deleted, or a stale link
          return;
        }
        if (++failures >= FAILURES_BEFORE_WARNING) setConnectionLost(true);
      }
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    };
    timer = setTimeout(poll, loaded ? POLL_MS : 0);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, loaded, polling, refresh, openProject]);

  return { open, openProject, refresh, connectionLost };
}
