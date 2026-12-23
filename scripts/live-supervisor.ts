/**
 * Keeps a live monitor running unattended: restarts it with exponential
 * backoff if it crashes, and exits when it stops normally (Ctrl+C, a stop
 * from the UI, or --minutes elapsed). Same arguments as scripts/live.ts.
 *
 *   npm run live -- kick.com/xqc
 */
import { spawn } from "node:child_process";
import path from "node:path";

const EXIT_ALREADY_RUNNING = 3;
const args = process.argv.slice(2);
const tsxCli = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
let backoff = 2_000;
let stopping = false;
let child: ReturnType<typeof spawn> | null = null;

const log = (msg: string, meta: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), level: "info", msg: `[supervisor] ${msg}`, meta }));

function startChild() {
  const startedAt = Date.now();
  child = spawn(process.execPath, [tsxCli, "--env-file=.env", "scripts/live.ts", ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  child.on("exit", (code, signal) => {
    child = null;
    if (stopping || code === 0 || code === EXIT_ALREADY_RUNNING) {
      log("monitor exited; supervisor done", { code });
      process.exit(code ?? 0);
    }
    // A monitor that ran a while before failing gets a fresh backoff.
    if (Date.now() - startedAt > 10 * 60_000) backoff = 2_000;
    log("monitor crashed; restarting", { code, signal, retryInMs: backoff });
    setTimeout(startChild, backoff);
    backoff = Math.min(backoff * 2, 5 * 60_000);
  });
}

for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
  process.on(sig, () => {
    stopping = true;
    // The child shares the console and receives Ctrl+C itself; just wait.
    if (!child) process.exit(0);
  });
}

startChild();
