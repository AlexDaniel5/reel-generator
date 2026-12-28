import { errors, type AppError } from "@/lib/errors";

interface ProcessError {
  code?: string | number | null;
  killed?: boolean;
  signal?: string | null;
  stderr?: string;
}

/**
 * yt-dlp's own "ERROR:" lines. Everything else (the command line in
 * `error.message`, file paths, progress output) is noise that can contain any
 * word, so it must never decide what we tell the user.
 */
function reportedErrors(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((l) => /^\s*ERROR\b/i.test(l));
  return (lines.length > 0 ? lines.join("\n") : stderr).toLowerCase().replace(/\u2019/g, "'");
}

const DISK_FULL =
  "The server ran out of disk space while downloading. Free up space (or set VIDEO_WORK_DIR to a larger disk) and try again.";

/**
 * YouTube sometimes answers a video's first download with a 403 and serves the
 * same video moments later. yt-dlp gives up on a 403 at once, because the links
 * it holds stay refused; only a new run, which fetches new links, can succeed.
 */
export function isRefusedDownload(e: unknown): boolean {
  return reportedErrors((e as ProcessError | null)?.stderr ?? "").includes("http error 403");
}

/** Translate a failed yt-dlp run into a typed, user-facing error. */
export function classifyYtdlpError(e: unknown, opts: { hasAuth: boolean }): AppError {
  const err = (e ?? {}) as ProcessError;
  if (err.code === "ENOENT") {
    return errors.downloadFailed(
      "yt-dlp is not installed. Run `npm run setup:ytdlp`, or set VIDEO_SOURCE_PROVIDER=mock for offline development.",
      e,
    );
  }
  if (err.killed) {
    return errors.downloadFailed("The download took too long and was stopped. Try a shorter video.", e);
  }

  const text = reportedErrors(err.stderr ?? "");
  const has = (...needles: string[]) => needles.some((n) => text.includes(n));

  if (has("private video")) return errors.videoPrivate();
  if (has("confirm your age", "age-restricted", "age restricted", "inappropriate for some users")) {
    return errors.ageRestricted(
      opts.hasAuth
        ? "This video is age-restricted and the signed-in account couldn't access it."
        : "This video is age-restricted. Sign in by providing your YouTube account cookies (set YTDLP_COOKIES_FROM_BROWSER=chrome, or YTDLP_COOKIES_FILE=/path/to/cookies.txt) and try again.",
    );
  }
  if (has("not a bot", "sign in to confirm")) {
    return errors.downloadFailed(
      opts.hasAuth
        ? "YouTube asked for additional verification even with the provided account."
        : "YouTube wants to confirm you're not a bot. Provide your account cookies via YTDLP_COOKIES_FROM_BROWSER or YTDLP_COOKIES_FILE and try again.",
      e,
    );
  }
  if (has("members-only", "join this channel")) {
    return errors.downloadFailed("This video is for channel members only.", e);
  }
  if (has("premieres in", "live event will begin", "is not currently live", "is offline")) {
    return errors.downloadFailed("This video hasn't aired yet. Try again once it's been published.", e);
  }
  if (has("in your country", "geo restriction", "geo-restricted")) {
    return errors.downloadFailed("This video isn't available in this server's country.", e);
  }
  if (has("http error 429", "too many requests", "rate-limited", "rate limit")) {
    return errors.downloadFailed(
      "YouTube is limiting requests from this server right now. Wait a while and try again.",
      e,
    );
  }
  if (has("no space left", "enospc")) return errors.downloadFailed(DISK_FULL, e);
  if (has("max-filesize", "larger than")) {
    return errors.downloadFailed("This video is too large to process. Try a shorter video.", e);
  }
  if (has("requested format is not available", "no video formats")) {
    return errors.downloadFailed("No downloadable video stream was available for this URL.", e);
  }
  if (isRefusedDownload(err)) {
    return errors.downloadFailed(
      "YouTube refused the download. Wait a minute and try again. If it keeps happening, update yt-dlp with `npm run setup:ytdlp`.",
      e,
    );
  }
  if (has("video unavailable", "has been removed", "no longer available")) {
    return errors.downloadFailed("This video is unavailable.", e);
  }
  if (
    has("timed out", "name resolution", "failed to resolve", "getaddrinfo", "connection re",
      "network is unreachable", "unable to connect")
  ) {
    return errors.network(undefined, e);
  }
  return errors.downloadFailed(undefined, e);
}

/** Explain a run that exited cleanly but left no media file behind. */
export function classifyMissingFile(output: string): AppError {
  const s = output.toLowerCase();
  if (s.includes("no space left") || s.includes("enospc")) return errors.downloadFailed(DISK_FULL);
  if (s.includes("max-filesize") || s.includes("larger than")) {
    return errors.downloadFailed("This video is too large to process. Try a shorter video.");
  }
  return errors.downloadFailed("The download did not produce a usable video file.");
}
