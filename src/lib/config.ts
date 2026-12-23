import path from "node:path";

/**
 * Centralised, typed access to environment configuration. Never read
 * `process.env` directly elsewhere — import from here so defaults and
 * validation live in one place.
 */

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

/**
 * A setting that must be one of a fixed set. A typo here used to fall back to
 * the mock provider without a word, i.e. "yt-dlp" instead of "ytdlp" produced
 * test-pattern videos, so an unknown value is an error.
 */
export function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const v = str(name, fallback).trim();
  if ((allowed as readonly string[]).includes(v)) return v as T;
  throw new Error(`${name}="${v}" is not valid. Use one of: ${allowed.join(", ")}.`);
}

export type VideoSourceProviderName = "mock" | "ytdlp";
export type TranscriptionProviderName = "mock" | "openai";
export type ClipProviderName = "mock" | "anthropic";
export type StorageProviderName = "local";

/** Clip length limits, checked together: min must leave room under max. */
export function clipLimits(): { minSeconds: number; maxSeconds: number } {
  const minSeconds = num("CLIP_MIN_SECONDS", 10);
  const maxSeconds = num("CLIP_MAX_SECONDS", 30);
  if (minSeconds < 1 || maxSeconds <= minSeconds) {
    throw new Error(
      `CLIP_MIN_SECONDS (${minSeconds}) must be at least 1 and less than CLIP_MAX_SECONDS (${maxSeconds}).`,
    );
  }
  return { minSeconds, maxSeconds };
}

export const config = {
  videoSource: {
    provider: oneOf<VideoSourceProviderName>("VIDEO_SOURCE_PROVIDER", ["mock", "ytdlp"], "mock"),
    ytdlpPath: str("YTDLP_PATH", "yt-dlp"),
    // Authenticate as your own signed-in YouTube account so content you're
    // entitled to view (e.g. age-restricted) downloads normally. Provide EITHER
    // a Netscape-format cookies.txt file OR a browser name to read cookies from.
    cookiesFile: str("YTDLP_COOKIES_FILE", ""),
    cookiesFromBrowser: str("YTDLP_COOKIES_FROM_BROWSER", ""),
    // yt-dlp YouTube player client. Leave empty for the default behaviour; when
    // cookies are supplied the provider pins the standard "default" client,
    // which avoids the "page needs to be reloaded" error some cookie sessions
    // trigger. Override here if a specific client is needed.
    playerClient: str("YTDLP_PLAYER_CLIENT", ""),
    // Max source resolution to download. 720p is plenty for 1080x1920 reels
    // (the frame is downscaled/cropped anyway) and keeps downloads small and the
    // merge fast. Raise to 1080 if you need maximum source quality.
    maxHeight: num("VIDEO_MAX_HEIGHT", 720),
    // Directory for large temporary downloads. Defaults to a ".work" dir under
    // the storage root (usually on a roomy disk) rather than the OS temp dir,
    // which on some systems (e.g. WSL) is a small tmpfs that a single HD video
    // download would overflow. Empty = use <STORAGE_PATH>/.work.
    workDir: str("VIDEO_WORK_DIR", ""),
    // Test-only: video ids the mock provider reports as private, so e2e tests
    // can exercise the unavailable-video error path offline. Empty by default.
    mockPrivateVideoIds: str("MOCK_PRIVATE_VIDEO_IDS", "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  },
  transcription: {
    provider: oneOf<TranscriptionProviderName>(
      "TRANSCRIPTION_PROVIDER",
      ["mock", "openai"],
      "mock",
    ),
    apiKey: str("TRANSCRIPTION_API_KEY", ""),
    baseUrl: str("TRANSCRIPTION_BASE_URL", "https://api.openai.com/v1"),
    model: str("TRANSCRIPTION_MODEL", "whisper-1"),
  },
  clips: {
    provider: oneOf<ClipProviderName>("CLIP_PROVIDER", ["mock", "anthropic"], "mock"),
    apiKey: str("AI_API_KEY", ""),
    model: str("AI_MODEL", "claude-opus-4-8"),
    ...clipLimits(),
    maxSuggestions: num("MAX_CLIP_SUGGESTIONS", 8),
    // Default analysis category for new projects (overridable per project in the
    // create request). "talking" = transcript engine; "smash_ultimate" = gameplay.
    category: str("CLIP_CATEGORY", "talking"),
  },
  gameplay: {
    // The coarse HUD pass decodes keyframes only (fast on long videos); the
    // refine pass densely re-samples (frames/sec) around detected stock losses.
    refineFps: num("GAMEPLAY_REFINE_FPS", 4),
    // Scene-cut detection full-decodes the video (slow on long videos) and only
    // lightly polishes clip in/out points, so it's off by default.
    sceneDetection: bool("GAMEPLAY_SCENE_DETECTION", false),
    // HUD percentage OCR is an opt-in enrichment. The robust primary signal is
    // audio energy; per-frame OCR of the stylized damage digits over busy
    // backgrounds is unreliable, so it's off by default. Enable only for clean,
    // direct-feed gameplay with the HUD regions tuned.
    hudOcr: bool("GAMEPLAY_HUD_OCR", false),
    // Ultimate HUD percentage regions as fractions of the frame (left/right
    // player). Override when a tournament overlay shifts the HUD. Empty = use
    // the built-in defaults in lib/gameplay/hud/ultimate.ts.
    hudLeft: str("GAMEPLAY_HUD_LEFT", ""), // "x,y,w,h"
    hudRight: str("GAMEPLAY_HUD_RIGHT", ""), // "x,y,w,h"
  },
  jobs: {
    // Each render already uses every core, so running many at once only makes
    // all of them late. 2 gave the shortest average wait when measured.
    maxRenders: Math.max(1, Math.floor(num("MAX_CONCURRENT_RENDERS", 2))),
    maxAnalyses: Math.max(1, Math.floor(num("MAX_CONCURRENT_ANALYSES", 2))),
  },
  storage: {
    provider: oneOf<StorageProviderName>("STORAGE_PROVIDER", ["local"], "local"),
    // Absolute path to the storage root.
    path: path.resolve(process.cwd(), str("STORAGE_PATH", "./storage")),
  },
  render: {
    // "fit"  = show the whole horizontal frame, centered on a solid background
    //          with title/captions on the bands (default).
    // "crop" = zoom/center-crop the frame to fill 9:16.
    framing: oneOf<"fit" | "crop">("VIDEO_FRAMING", ["fit", "crop"], "fit"),
    // Background colour for the fit layout's bands.
    bandColor: str("VIDEO_BAND_COLOR", "white"),
  },
} as const;

export type AppConfig = typeof config;
