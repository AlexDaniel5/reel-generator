import path from "node:path";
import { config } from "@/lib/config";
import { MockVideoSourceProvider } from "./mock-provider";
import { YtdlpVideoSourceProvider } from "./ytdlp-provider";
import type { VideoSourceProvider } from "./types";

/** Resolve the configured video-source provider. */
export function getVideoSourceProvider(): VideoSourceProvider {
  switch (config.videoSource.provider) {
    case "ytdlp":
      return new YtdlpVideoSourceProvider(
        config.videoSource.ytdlpPath,
        {
          cookiesFile: config.videoSource.cookiesFile || undefined,
          cookiesFromBrowser: config.videoSource.cookiesFromBrowser || undefined,
          playerClient: config.videoSource.playerClient || undefined,
        },
        {
          maxHeight: config.videoSource.maxHeight,
          // Download onto a roomy disk, not the (possibly tiny) OS temp dir.
          workDir: config.videoSource.workDir || path.join(config.storage.path, ".work"),
        },
      );
    case "mock":
    default:
      return new MockVideoSourceProvider(config.videoSource.mockPrivateVideoIds);
  }
}

export { parseYouTubeUrl } from "./url";
export type { VideoSource, VideoSourceProvider } from "./types";
