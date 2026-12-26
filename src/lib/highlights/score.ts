import { SCORE_KEYS, type GameProfile, type Verdict } from "./types";

/** Weighted 0-100. Only what the model saw counts; loudness isn't an input. */
export function overallScore(v: Pick<Verdict, "scores">, profile: GameProfile): number {
  const total = SCORE_KEYS.reduce((sum, k) => sum + profile.weights[k], 0);
  const weighted = SCORE_KEYS.reduce((sum, k) => sum + v.scores[k] * profile.weights[k], 0);
  return Math.round((weighted / total) * 10);
}

/**
 * Why a moment must not be recommended, or null if it may be. The model's overall
 * yes isn't enough: there must also be no single fatal weakness that a good
 * average would hide. Applied to both looks at a moment.
 */
export function rejection(v: Verdict, score: number, minScore: number): string | null {
  if (!v.worthPosting) return v.concerns || "Not worth posting.";
  if (v.scores.entertainment < 6) return `Not entertaining enough. ${v.concerns}`.trim();
  if (v.scores.payoff < 5) return `No real payoff. ${v.concerns}`.trim();
  if (v.scores.context < 5) return `Hard to follow on its own. ${v.concerns}`.trim();
  if (v.scores.visualInterest < 4) return `Nothing much to see. ${v.concerns}`.trim();
  if (score < minScore) return `Scored ${score}, below the ${minScore} needed. ${v.concerns}`.trim();
  return null;
}
