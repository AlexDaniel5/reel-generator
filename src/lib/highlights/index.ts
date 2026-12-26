import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSentences } from "@/lib/ai/narrative";
import { logger } from "@/lib/logger";
import { UnusableAnswer, type VisionModel } from "@/lib/vision";
import type { Transcript, VideoMetadata } from "@/types";
import { cleanCut } from "./boundaries";
import { contactSheets } from "./frames";
import { JUDGE_GRID, judgeCandidate, judgeWindow } from "./judge";
import { reviewCut, reviewWindow } from "./review";
import { overallScore, rejection } from "./score";
import { measureSignals, unexplainedSpikes, type Signals } from "./signals";
import { pickCandidates, SURVEY_GRID, SURVEY_STEP, surveyVideo } from "./survey";
import type { Candidate, GameProfile, Highlight } from "./types";

export type { GameProfile, Highlight } from "./types";
export { GTA6 } from "./profiles/gta6";

/** Spots the survey ignored that still get one look because something changed. */
const SPIKES_TO_CHECK = 3;

/** The first look only has to be this close to the bar; the review decides. */
const FIRST_LOOK_MARGIN = 10;

export interface HighlightOptions {
  minScore: number;
  minSeconds: number;
  maxSeconds: number;
  maxCandidates: number;
}

export interface HighlightInput {
  sourcePath: string;
  meta: VideoMetadata;
  title: string;
  /** Null when nothing was transcribed; everything still works from the picture. */
  transcript: Transcript | null;
}

export interface HighlightReport {
  /** Best first. May be empty: some videos have nothing worth posting. */
  recommended: Highlight[];
  /** Everything else that got a close look, with the reason it was turned down. */
  rejected: Highlight[];
}

/**
 * Find the moments of a gameplay video worth posting.
 *
 *   survey   the model skims the whole video at one small frame every 2 seconds
 *   judge    it studies each candidate, before, during and after, and picks a cut
 *   review   a second look at only that cut, without being told the first opinion
 *
 * Code turns each opinion into a score and applies the rejection rules, and both
 * looks have to pass. The review's description is the one people read.
 *
 * Every recommendation therefore rests on something the model saw and described.
 */
export async function findHighlights(
  model: VisionModel,
  profile: GameProfile,
  input: HighlightInput,
  options: HighlightOptions,
  onProgress: (stage: string, fraction: number) => Promise<void> | void = () => {},
): Promise<HighlightReport> {
  const { sourcePath, meta, title, transcript } = input;
  const sentences = transcript ? buildSentences(transcript) : [];
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "highlights-"));
  try {
    await onProgress("Sampling the gameplay", 0);
    const [sheets, signals] = await Promise.all([
      contactSheets(sourcePath, meta, path.join(work, "survey"), {
        start: 0,
        end: meta.durationSec,
        step: SURVEY_STEP,
        ...SURVEY_GRID,
        timeoutMs: Math.max(120_000, Math.ceil(meta.durationSec * 400)),
      }),
      measureSignals(sourcePath, meta.durationSec),
    ]);

    const survey = await surveyVideo(
      model, profile, sheets, sentences, { title, durationSec: meta.durationSec },
      (sec) => onProgress("Watching the gameplay", 0.1 + 0.4 * (sec / meta.durationSec)),
    );
    const candidates = chooseCandidates(survey.candidates, signals, options.maxCandidates);

    const judged: Highlight[] = [];
    for (const [i, candidate] of candidates.entries()) {
      await onProgress(`Judging moment ${i + 1} of ${candidates.length}`, 0.5 + 0.5 * (i / candidates.length));
      const window = judgeWindow(candidate, meta.durationSec);
      const dir = path.join(work, `judge-${i}`);
      try {
        const closeUp = await contactSheets(sourcePath, meta, dir, { ...window, ...JUDGE_GRID, timeoutMs: 60_000 });
        const first = await judgeCandidate(model, profile, candidate, window, closeUp, sentences, title);
        const cut = cleanCut(first, sentences, signals.audio, meta.durationSec, options);
        const firstScore = overallScore(first, profile);
        const doubt = first.evidence.length === 0
          ? "The frames don't show a specific event."
          : rejection(first, firstScore, options.minScore - FIRST_LOOK_MARGIN);
        if (doubt) {
          judged.push({ ...first, ...cut, title: first.whatHappens, hook: "", score: firstScore, rejected: doubt });
          continue;
        }
        const clip = reviewWindow(cut);
        const frames = await contactSheets(sourcePath, meta, path.join(dir, "clip"), {
          ...clip, ...JUDGE_GRID, timeoutMs: 60_000,
        });
        const review = await reviewCut(model, profile, clip, frames, sentences);
        const score = overallScore(review, profile);
        judged.push({
          ...review,
          ...cut,
          score,
          rejected: review.complete ? rejection(review, score, options.minScore) : "The clip ends before the outcome is clear.",
        });
      } catch (e) {
        if (!(e instanceof UnusableAnswer)) throw e;
        logger.warn("candidate skipped", { ...candidate, cause: e.message });
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    const report = settle(judged);
    logger.info("highlights found", {
      model: model.name,
      noted: survey.candidates.length,
      unreadableMinutes: survey.skipped,
      judged: judged.length,
      recommended: report.recommended.length,
      rejected: report.rejected.length,
    });
    return report;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

function chooseCandidates(notes: Candidate[], signals: Signals, max: number): Candidate[] {
  const picked = pickCandidates(notes, max);
  return [...picked, ...unexplainedSpikes(signals, notes, SPIKES_TO_CHECK)].sort((a, b) => a.start - b.start);
}

/** Best first, with weaker versions of an already-recommended moment turned down. */
export function settle(judged: Highlight[]): HighlightReport {
  const recommended: Highlight[] = [];
  const rejected = judged.filter((h) => h.rejected);
  for (const h of judged.filter((x) => !x.rejected).sort((a, b) => b.score - a.score)) {
    const twin = recommended.find((r) => Math.min(h.end, r.end) - Math.max(h.start, r.start) > 1);
    if (twin) rejected.push({ ...h, rejected: `Overlaps a stronger clip: "${twin.title}".` });
    else recommended.push(h);
  }
  return { recommended, rejected: rejected.sort((a, b) => b.score - a.score) };
}
