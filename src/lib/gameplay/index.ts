import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { logger } from "@/lib/logger";
import type { VideoMetadata } from "@/types";
import type { GameplaySignals, HudModel, HudSample } from "./types";
import { sampleRegion } from "./frames";
import { createDigitOcr, type DigitOcr } from "./ocr";
import { detectAudioPeaks } from "./audio";
import { detectSceneCuts } from "./scene";
import { buildGames, findResetWindows } from "./engine";

export { ultimateHudModel } from "./hud/ultimate";
export { selectSmashClips } from "./select";
export type { SmashSelectOptions } from "./select";

// Refine-pass bounds, so a mis-tuned HUD (noisy OCR) can never explode the
// refine step into a dense full-decode of the whole video.
const MAX_REFINE_WINDOW_SEC = 12; // a merged window longer than this = noise
const MAX_REFINE_WINDOWS = 60; // too many distinct stock losses = noise
const MAX_REFINE_COVERAGE_FRAC = 0.4; // refine must cover < 40% of the video
const ANALYSIS_BUDGET_MS = 6 * 60_000; // hard overall wall-clock cap

export interface GameplayExtractOptions {
  hud: HudModel;
  /** fps for the dense refine pass around detected KOs. The coarse whole-video
   *  pass decodes keyframes only, so it has no fps. */
  refineFps: number;
  /** Run scene-cut detection (full decode — slow on long videos). Optional
   *  polish for clip in/out points; off by default. */
  sceneDetection?: boolean;
  /** Run the HUD percentage OCR passes. Off by default: per-frame OCR of the
   *  stylized colored damage digits over busy tournament backgrounds is
   *  unreliable, and audio-energy is the robust primary signal. Enable only for
   *  clean, direct-feed gameplay where the HUD regions are tuned. */
  hudOcr?: boolean;
}

/**
 * Extract the gameplay signal timeline for a video. The always-on, robust
 * signal is **audio energy** (the loud moments are the highlights). HUD
 * percentage OCR is an opt-in enrichment (`hudOcr`) — a fast keyframe coarse
 * pass + dense refine around detected stock losses — gated because OCR of the
 * on-screen damage numbers is brittle on real footage.
 *
 * Long videos (20-40 min) are the common case, so no pass fully decodes the
 * video by default. Extraction is fail-soft: on any error/timeout we log and
 * return whatever signals we have, so the job completes rather than hard-failing.
 */
export async function analyzeGameplay(
  sourcePath: string,
  metadata: VideoMetadata,
  options: GameplayExtractOptions,
): Promise<GameplaySignals> {
  const durationSec = metadata.durationSec;
  const empty: GameplaySignals = {
    durationSec: Math.max(0, durationSec),
    hud: [],
    audioPeaks: [],
    sceneCuts: [],
    games: [],
  };
  if (!(durationSec > 0)) return empty;

  // Per-subprocess ceiling. Keyframe decode is ~30x realtime, so ~0.4x realtime
  // is very generous while still capping a pathological (dense-keyframe) decode
  // instead of letting it grind for the whole video's length.
  const decodeTimeoutMs = Math.min(5 * 60_000, Math.max(90_000, Math.round(durationSec * 400)));
  // Cap the optional (best-effort) scene/audio passes so they can't dominate.
  const auxTimeoutMs = Math.min(decodeTimeoutMs, 4 * 60_000);
  // Overall wall-clock budget: a hard stop so analysis can never hang, whatever
  // misbehaves. On expiry we proceed with whatever HUD we have so far.
  const deadline = Date.now() + ANALYSIS_BUDGET_MS;

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "smash-"));
  let ocr: DigitOcr | null = null;

  try {
    // Audio + scene detection are independent of OCR — run them concurrently.
    // Scene detection full-decodes the video, so it's gated (off by default).
    const [audioPeaks, sceneCuts] = await Promise.all([
      detectAudioPeaks(sourcePath, workDir, auxTimeoutMs),
      options.sceneDetection ? detectSceneCuts(sourcePath, undefined, auxTimeoutMs) : Promise.resolve([]),
    ]);

    // --- HUD OCR (opt-in enrichment) ---
    let hud: HudSample[] = [];
    let games: ReturnType<typeof buildGames> = [];
    if (options.hudOcr) {
      ocr = await createDigitOcr();

      // Coarse keyframe pass over the whole video. Cap OCR to ~1 reading / 1.5s
      // so a dense-keyframe encode can't balloon it.
      hud = await readHud(ocr, {
        sourcePath,
        hud: options.hud,
        mode: "keyframe",
        startSec: 0,
        endSec: durationSec,
        dir: path.join(workDir, "coarse"),
        timeoutMs: decodeTimeoutMs,
        maxFrames: Math.ceil(durationSec / 1.5),
        deadline,
      });

      // Keyframe spacing is irregular; bridge within-game quiet stretches up to
      // ~2.5x the median sample spacing.
      const gapBridge = computeGapBridge(hud);

      // Refine around detected stock losses — guarded against a mis-tuned HUD
      // (noisy OCR) that would otherwise turn refine into a dense full-decode.
      const rawWindows = findResetWindows(hud);
      const windows = rawWindows.filter((w) => w.end - w.start <= MAX_REFINE_WINDOW_SEC);
      const coverage = windows.reduce((s, w) => s + (w.end - w.start), 0);
      const noisy =
        windows.length > MAX_REFINE_WINDOWS || coverage > durationSec * MAX_REFINE_COVERAGE_FRAC;
      if (noisy) {
        logger.warn("skipping HUD refine: HUD likely mis-tuned (too many stock-loss signals)", {
          rawWindows: rawWindows.length,
          keptWindows: windows.length,
          hint: "adjust GAMEPLAY_HUD_LEFT / GAMEPLAY_HUD_RIGHT for this footage",
        });
      } else {
        for (let i = 0; i < windows.length; i++) {
          if (Date.now() > deadline) break;
          const w = windows[i]!;
          const extra = await readHud(ocr, {
            sourcePath,
            hud: options.hud,
            mode: "dense",
            fps: options.refineFps,
            startSec: Math.max(0, w.start),
            endSec: Math.min(durationSec, w.end),
            dir: path.join(workDir, `refine-${i}`),
            timeoutMs: 60_000,
          });
          hud = mergeHud(hud, extra);
        }
      }
      games = buildGames(hud, gapBridge);
    }
    logger.info("gameplay analysis complete", {
      primarySignal: "audio",
      audioPeaks: audioPeaks.length,
      topAudioStrength: audioPeaks[0]?.strength ?? 0,
      hudOcr: !!options.hudOcr,
      hudSamples: hud.length,
      games: games.length,
      kos: games.reduce((n, g) => n + g.events.filter((e) => e.kind !== "game_end").length, 0),
      sceneCuts: sceneCuts.length,
    });

    return { durationSec, hud, audioPeaks, sceneCuts, games };
  } catch (e) {
    logger.error("gameplay analysis failed; returning no signals", { cause: e });
    return empty;
  } finally {
    if (ocr) await ocr.close();
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Bridge gap = clamp(2.5 x median sample spacing) into [3s, 20s]. */
function computeGapBridge(hud: HudSample[]): number {
  if (hud.length < 3) return 3;
  const gaps: number[] = [];
  for (let i = 1; i < hud.length; i++) gaps.push(hud[i]!.t - hud[i - 1]!.t);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)] ?? 3;
  return Math.min(20, Math.max(3, median * 2.5));
}

/** Sample both HUD percentage regions across a window and OCR them into
 *  time-aligned HudSamples. */
async function readHud(
  ocr: DigitOcr,
  opts: {
    sourcePath: string;
    hud: HudModel;
    mode: "keyframe" | "dense";
    fps?: number;
    startSec: number;
    endSec: number;
    dir: string;
    timeoutMs?: number;
    /** Upper bound on frames to OCR (keyframe pass); extras are strided out so a
     *  dense-keyframe encode can't balloon the OCR count. */
    maxFrames?: number;
    /** Wall-clock deadline (ms epoch); OCR stops once reached. */
    deadline?: number;
  },
): Promise<HudSample[]> {
  const common = {
    sourcePath: opts.sourcePath,
    mode: opts.mode,
    fps: opts.fps,
    startSec: opts.startSec,
    endSec: opts.endSec,
    outDir: opts.dir,
    timeoutMs: opts.timeoutMs,
  };
  let leftFrames = await sampleRegion({ ...common, region: opts.hud.left, prefix: "l" });
  let rightFrames = await sampleRegion({ ...common, region: opts.hud.right, prefix: "r" });

  // Keep left/right aligned by index while capping the OCR workload.
  if (opts.maxFrames && leftFrames.length > opts.maxFrames) {
    const stride = Math.ceil(leftFrames.length / opts.maxFrames);
    leftFrames = leftFrames.filter((_, i) => i % stride === 0);
    rightFrames = rightFrames.filter((_, i) => i % stride === 0);
  }

  const n = Math.min(leftFrames.length, rightFrames.length);
  const samples: HudSample[] = [];
  for (let i = 0; i < n; i++) {
    if (opts.deadline && Date.now() > opts.deadline) break; // budget exhausted
    const l = await ocr.readPercent(leftFrames[i]!.file);
    const r = await ocr.readPercent(rightFrames[i]!.file);
    samples.push({
      t: leftFrames[i]!.t,
      pLeft: l,
      pRight: r,
      digitsPresent: l !== null || r !== null,
    });
  }
  return samples;
}

/** Merge a finer-grained sample set into the base timeline, de-duplicating
 *  near-identical timestamps (refined readings win). */
function mergeHud(base: HudSample[], extra: HudSample[]): HudSample[] {
  if (extra.length === 0) return base;
  const all = [...base, ...extra].sort((a, b) => a.t - b.t);
  const out: HudSample[] = [];
  for (const s of all) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.t - s.t) < 0.05) {
      // Prefer the reading that actually saw digits.
      if (!last.digitsPresent && s.digitsPresent) out[out.length - 1] = s;
      continue;
    }
    out.push(s);
  }
  return out;
}
