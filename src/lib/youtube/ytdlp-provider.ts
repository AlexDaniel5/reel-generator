import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { run, FFMPEG_PATH, type RunResult } from "@/lib/video/ffmpeg";
import { errors, type AppError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { parseYouTubeUrl } from "./url";
import { classifyMissingFile, classifyYtdlpError, isRefusedDownload } from "./ytdlp-errors";
import type { CaptionNeed, VideoSource, VideoSourceProvider } from "./types";

/**
 * Caption tracks to ask for, best first. Uploaded regional tracks beat "en"
 * (often auto-generated); "en-orig" is always auto-generated. The list is
 * explicit because a pattern like "en.*" also matches machine translations,
 * and every extra track is another request that can trip rate limiting.
 */
const CAPTION_LANGS = ["en-US", "en-GB", "en", "en-orig"];

/** Enough of a description to have its names; the rest is mostly links. */
const MAX_ABOUT = 6000;

/** Waits before asking again for a video YouTube refused; it relents within a minute. */
const REFUSED_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

type CaptionResult =
  | { status: "found"; path: string }
  | { status: "none" }
  | { status: "failed"; error: AppError };

export interface YtdlpAuthOptions {
  /** Path to a Netscape-format cookies.txt exported from a signed-in browser. */
  cookiesFile?: string;
  /** Browser to read cookies from directly, e.g. "chrome" or "firefox". */
  cookiesFromBrowser?: string;
  /** Override the YouTube player client (advanced). */
  playerClient?: string;
}

export interface YtdlpDownloadOptions {
  /** Max source resolution to download (height in px). */
  maxHeight?: number;
  /** Base directory for large temp downloads (defaults to the OS temp dir). */
  workDir?: string;
  /** How long to wait before each new try at a refused download. */
  retryDelaysMs?: number[];
}

/**
 * Real YouTube retrieval via the `yt-dlp` binary. It does not circumvent access
 * controls (auth, DRM, age gates). To access content that requires a signed-in
 * account - such as age-restricted videos the user is entitled to view - it can
 * be given the user's own account cookies so yt-dlp authenticates as them, the
 * same as watching the video in their browser. Errors are mapped to typed,
 * user-facing messages.
 */
export class YtdlpVideoSourceProvider implements VideoSourceProvider {
  readonly name = "ytdlp";

  constructor(
    private readonly binary: string,
    private readonly auth: YtdlpAuthOptions = {},
    private readonly download: YtdlpDownloadOptions = {},
  ) {}

  /** yt-dlp flags that authenticate as the user's own account, if configured. */
  private authArgs(): string[] {
    const args: string[] = [];
    if (this.auth.cookiesFile) args.push("--cookies", this.auth.cookiesFile);
    else if (this.auth.cookiesFromBrowser)
      args.push("--cookies-from-browser", this.auth.cookiesFromBrowser);

    // Some cookie sessions make YouTube's implicitly-chosen player client fail
    // with "The page needs to be reloaded". Pinning the standard "default"
    // client avoids it. An explicit override always wins.
    const client = this.auth.playerClient || (this.hasAuth ? "default" : "");
    if (client) args.push("--extractor-args", `youtube:player_client=${client}`);

    return args;
  }

  private get hasAuth(): boolean {
    return !!(this.auth.cookiesFile || this.auth.cookiesFromBrowser);
  }

  async getVideo(
    url: string,
    { captions: captionNeed = "optional" }: { captions?: CaptionNeed } = {},
  ): Promise<VideoSource> {
    const { canonicalUrl } = parseYouTubeUrl(url); // validate first

    // Large HD downloads go on a roomy disk, not the (possibly tiny) OS temp dir
    // - on WSL /tmp is a small tmpfs that a single HD video would overflow,
    // which makes yt-dlp's merge fail with "No space left on device".
    const base = this.download.workDir || os.tmpdir();
    const maxHeight = this.download.maxHeight && this.download.maxHeight > 0 ? this.download.maxHeight : 720;
    await fs.mkdir(base, { recursive: true });
    const tmpDir = await fs.mkdtemp(path.join(base, "reel-src-"));
    // Deterministic output name; yt-dlp fills the extension.
    const outTemplate = path.join(tmpDir, "source.%(ext)s");

    const dispose = () => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

    try {
      // Captions first: they take seconds, the video can take many minutes. When
      // nothing else can supply the words, there is no point downloading it.
      const captions: CaptionResult =
        captionNeed === "skip"
          ? { status: "none" }
          : await this.fetchCaptions(canonicalUrl, outTemplate, tmpDir);
      if (captionNeed === "required") {
        if (captions.status === "none") throw errors.noCaptions();
        if (captions.status === "failed") throw captions.error;
      }

      const { file, title, about } = await this.downloadVideo(canonicalUrl, outTemplate, tmpDir, maxHeight);
      return {
        localPath: path.join(tmpDir, file),
        subtitlePath: captions.status === "found" ? captions.path : undefined,
        title,
        about,
        dispose,
      };
    } catch (e) {
      await dispose();
      throw e;
    }
  }

  /** Download the video itself and return its file name within `tmpDir`. */
  private async downloadVideo(
    canonicalUrl: string,
    outTemplate: string,
    tmpDir: string,
    maxHeight: number,
  ): Promise<{ file: string; title: string; about: string }> {
    const args = [
      ...this.authArgs(),
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      "--restrict-filenames",
      // Cap at the configured resolution and prefer H.264/AAC in an mp4
      // container so the file is a reasonable size and fast to re-encode. The
      // trailing `/best` is a catch-all so unusual streams (HLS-only, no height
      // metadata) still work.
      "-f",
      `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/bv*+ba/b/best`,
      "-S",
      "vcodec:h264,ext:mp4,res,acodec:aac",
      "--merge-output-format",
      "mp4",
      // yt-dlp needs ffmpeg to merge separate video/audio streams; use the
      // bundled ffmpeg-static binary so no system install is required.
      "--ffmpeg-location",
      FFMPEG_PATH,
      // Guard against pathologically large downloads (very long / high-bitrate).
      "--max-filesize",
      "2000M",
      "-o",
      outTemplate,
      "--print-json",
      canonicalUrl,
    ];

    const { stdout, stderr } = await this.runDownload(args);

    const info = this.parseInfo(stdout);
    const file = await this.resolveMediaFile(tmpDir, info);
    if (!file) {
      logger.error("yt-dlp produced no media file", {
        files: await fs.readdir(tmpDir).catch(() => []),
        stderrTail: stderr.slice(-800),
      });
      throw classifyMissingFile(`${stdout.slice(0, 4000)}\n${stderr}`);
    }
    const text = (key: string) => (typeof info?.[key] === "string" ? (info[key] as string) : "");
    return {
      file,
      title: text("title") || "YouTube video",
      // Not the tags: they are typed for search, common misspellings included.
      about: [text("title"), text("channel"), text("description")].join("\n").slice(0, MAX_ABOUT),
    };
  }

  /**
   * Run a download, starting over when YouTube refuses it. Tries share a folder,
   * so whatever had arrived before the refusal is not downloaded again.
   */
  private async runDownload(args: string[]): Promise<RunResult> {
    const delays = this.download.retryDelaysMs ?? REFUSED_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(this.binary, args, { timeoutMs: 20 * 60_000 });
      } catch (e) {
        const waitMs = delays[attempt];
        if (waitMs === undefined || !isRefusedDownload(e)) {
          throw classifyYtdlpError(e, { hasAuth: this.hasAuth });
        }
        logger.warn("YouTube refused the download, trying again", { attempt: attempt + 1, waitMs });
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  private parseInfo(stdout: string): Record<string, unknown> | null {
    const line = stdout.trim().split("\n").filter(Boolean).pop();
    if (!line) return null;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Find the downloaded media file, ignoring subtitle/metadata sidecars. */
  private async resolveMediaFile(
    dir: string,
    info: Record<string, unknown> | null,
  ): Promise<string | null> {
    // 1. yt-dlp's own reported final path (survives merges / remuxes).
    let reported: unknown;
    const rd = info?.["requested_downloads"];
    if (Array.isArray(rd) && rd[0] && typeof rd[0] === "object") {
      reported = (rd[0] as Record<string, unknown>)["filepath"];
    }
    reported = reported ?? info?.["filepath"] ?? info?.["_filename"];
    if (typeof reported === "string" && reported) {
      const base = path.basename(reported);
      const p = path.join(dir, base);
      const st = await fs.stat(p).catch(() => null);
      if (st?.isFile() && st.size > 0) return base;
    }

    // 2. Largest non-sidecar file that actually has bytes.
    const files = await fs.readdir(dir).catch(() => []);
    let best: string | null = null;
    let bestSize = 0;
    for (const f of files) {
      if (/\.(vtt|srt|ass|json|part|ytdl|temp|jpg|jpeg|png|webp|description)$/i.test(f)) {
        continue;
      }
      const st = await fs.stat(path.join(dir, f)).catch(() => null);
      if (st?.isFile() && st.size > bestSize) {
        best = f;
        bestSize = st.size;
      }
    }
    return best;
  }

  /**
   * Fetch English captions without downloading the video. "None exist" and "the
   * fetch failed" are different outcomes: the first is a fact about the video,
   * the second is worth retrying, and the user needs to know which it was.
   */
  private async fetchCaptions(
    url: string,
    outTemplate: string,
    dir: string,
  ): Promise<CaptionResult> {
    let failure: unknown = null;
    try {
      await run(
        this.binary,
        [
          ...this.authArgs(),
          "--no-playlist",
          "--no-warnings",
          "--no-progress",
          "--restrict-filenames",
          "--skip-download",
          "--write-subs",
          "--write-auto-subs",
          "--sub-langs",
          CAPTION_LANGS.join(","),
          "--convert-subs",
          "vtt",
          "--ffmpeg-location",
          FFMPEG_PATH,
          "-o",
          outTemplate,
          url,
        ],
        { timeoutMs: 60_000 },
      );
    } catch (e) {
      failure = e;
    }

    // yt-dlp exits non-zero if any one track fails, even when it saved another,
    // so look at what arrived before deciding it failed.
    const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith(".vtt"));
    for (const lang of CAPTION_LANGS) {
      const match = files.find((f) => f.endsWith(`.${lang}.vtt`));
      if (match) return { status: "found", path: path.join(dir, match) };
    }
    if (!failure) return { status: "none" };

    const error = this.captionError(failure);
    logger.warn("caption fetch failed", { code: error.code, message: error.message });
    return { status: "failed", error };
  }

  private captionError(e: unknown): AppError {
    // The caption request also resolves the video, so problems with the video
    // itself (private, age-restricted, …) surface here first. Report those as
    // what they are; only failures of the caption download are about captions.
    const stderr = String((e as { stderr?: string }).stderr ?? "");
    if (!/unable to download video subtitles/i.test(stderr)) {
      return classifyYtdlpError(e, { hasAuth: this.hasAuth });
    }
    return /429|too many requests/i.test(stderr)
      ? errors.captionsFailed(
          "YouTube is limiting caption downloads right now, and no transcription service is set up. Wait a few minutes and try again.",
          e,
        )
      : errors.captionsFailed(undefined, e);
  }
}
