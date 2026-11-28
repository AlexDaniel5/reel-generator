import { runFfmpeg } from "@/lib/video/ffmpeg";
import { logger } from "@/lib/logger";

/**
 * Scene-cut detection. Hard visual transitions mark game boundaries: the jump
 * from gameplay to the "GAME!" results freeze, stage loads, replays, and the
 * character-select screen. Combined with sustained HUD-digit absence in the
 * engine, these segment a video into individual games.
 *
 * ffmpeg's `select='gt(scene,T)'` emits the frames where the inter-frame
 * difference exceeds T; `showinfo` logs each selected frame's `pts_time` to
 * stderr, which we parse. We downscale first so detection is fast.
 */

const DEFAULT_THRESHOLD = 0.4;

/** Detect scene-cut timestamps (seconds). Best-effort: returns [] on failure. */
export async function detectSceneCuts(
  sourcePath: string,
  threshold = DEFAULT_THRESHOLD,
  timeoutMs?: number,
): Promise<number[]> {
  try {
    const { stderr } = await runFfmpeg(
      [
        "-i",
        sourcePath,
        "-vf",
        `scale=320:-2,select='gt(scene,${threshold})',showinfo`,
        "-an",
        "-f",
        "null",
        "-",
      ],
      timeoutMs,
    );
    const cuts: number[] = [];
    const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stderr)) !== null) {
      const t = Number(m[1]);
      if (Number.isFinite(t)) cuts.push(+t.toFixed(3));
    }
    return cuts.sort((a, b) => a - b);
  } catch (e) {
    logger.warn("scene-cut detection failed", { cause: e });
    return [];
  }
}
