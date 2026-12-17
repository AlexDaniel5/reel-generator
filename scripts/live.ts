/**
 * Live monitor entry point.
 *
 *   npm run live                    # monitors LIVE_CHANNEL (default: xqc)
 *   npm run live -- kick.com/xqc    # any Kick channel slug or URL
 *   npm run live -- xqc --minutes 30
 *
 * Runs until Ctrl+C (pending clips are finished before exit). Sessions and
 * clips show up in the web UI's "Live" tab.
 */
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { parseKickChannel } from "@/lib/live/kick";
import { LiveMonitor } from "@/lib/live/monitor";

async function main() {
  const args = process.argv.slice(2);
  const minutesIdx = args.indexOf("--minutes");
  const minutes = minutesIdx >= 0 ? Number(args[minutesIdx + 1]) : 0;
  const positional = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--minutes");
  const channel = parseKickChannel(positional[0] ?? config.live.channel);
  if (!channel) {
    console.error(`Not a Kick channel: ${positional[0]}`);
    process.exit(2);
  }

  const monitor = new LiveMonitor({
    channel,
    maxRuntimeSec: minutes > 0 ? Math.round(minutes * 60) : undefined,
  });

  let signals = 0;
  const onSignal = (sig: string) => {
    signals++;
    if (signals > 1) {
      logger.warn("forced exit");
      process.exit(1);
    }
    void monitor.stop(`received ${sig}`);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGBREAK", () => onSignal("SIGBREAK"));
  process.on("unhandledRejection", (e) => logger.error("unhandled rejection", { cause: e }));
  // State after an uncaught exception is unknown: exit and let the supervisor
  // restart a clean monitor (the stale session is closed on the next start).
  process.on("uncaughtException", (e) => {
    logger.error("uncaught exception; exiting for restart", { cause: e });
    process.exit(1);
  });

  await monitor.start();
  await monitor.wait();
  logger.info("live monitor exited", { sessionId: monitor.id });
  process.exit(0);
}

main().catch((e) => {
  const msg = (e as Error).message;
  logger.error("live monitor failed to start", { cause: msg });
  // 3 = another monitor already owns this channel (supervisor must not retry).
  process.exit(/already running/.test(msg) ? 3 : 1);
});
