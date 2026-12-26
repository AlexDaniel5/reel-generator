import { z } from "zod/v4";
import { SCORE_KEYS, type GameProfile, type ScoreKey } from "./types";

/**
 * Shapes the answers share. They only use fixed choices and patterns, which the
 * model server enforces while the model writes. Asked for "a number from 0 to
 * 10", models drift to 0.8 or -1; asked for "m:ss", they write a sentence.
 */
export const timeStamp = (what: string) => z.string().regex(/^[0-9]{1,3}:[0-9]{2}$/).describe(`m:ss, ${what}`);

const outOfTen = (what: string) => z.literal([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).describe(what);

const QUESTIONS: Record<ScoreKey, string> = {
  entertainment: "Funny, exciting or surprising to a stranger",
  unexpectedness: "Would a viewer see it coming?",
  visualInterest: "Is there something to look at?",
  context: "Makes sense without the rest of the video",
  payoff: "Builds to a clear outcome",
  hook: "The first two seconds make you stay",
  replay: "Worth a second watch",
  shareability: "Worth sending to a friend",
};

export const scoresShape = z.object(
  Object.fromEntries(SCORE_KEYS.map((k) => [k, outOfTen(QUESTIONS[k])])) as Record<ScoreKey, ReturnType<typeof outOfTen>>,
);

export const categoryShape = (profile: GameProfile) =>
  z.enum(Object.keys(profile.categories) as [string, ...string[]]);

export const SCALE =
  "Scores, 0 to 10: 2 = nothing there. 4 = something happens but it is ordinary. 6 = mildly amusing. 8 = most viewers would enjoy it. 10 = rare, unforgettable. Use the whole range and judge each score separately.";

export const categoryGuide = (profile: GameProfile) =>
  `Categories: ${Object.entries(profile.categories).map(([id, d]) => `${id} (${d})`).join("; ")}.`;
