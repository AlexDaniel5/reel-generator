import { config } from "@/lib/config";
import { recoverLiveVerticalRenders } from "@/lib/live/vertical";
import { logger } from "@/lib/logger";
import { downloadDir } from "@/lib/youtube";
import { removeStaleDownloads } from "./cleanup";
import { recoverInterruptedJobs } from "./manager";

/** Put things in order after the previous process, however it ended. */
export async function onServerStart(): Promise<void> {
  try {
    await recoverInterruptedJobs();
    await recoverLiveVerticalRenders();
  } catch (e) {
    // Most likely the database hasn't been created yet; the app can still start.
    logger.warn("could not check for interrupted jobs (has `npm run db:push` been run?)", {
      cause: e,
    });
  }
  if (config.videoSource.provider === "ytdlp") await removeStaleDownloads(downloadDir());
}
