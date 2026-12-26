/** What a judged moment is scored on, each 0-10. */
export const SCORE_KEYS = [
  "entertainment",
  "unexpectedness",
  "visualInterest",
  "context",
  "payoff",
  "hook",
  "replay",
  "shareability",
] as const;
export type ScoreKey = (typeof SCORE_KEYS)[number];
export type Scores = Record<ScoreKey, number>;

/**
 * Everything the pipeline needs to know about one game. Supporting another game
 * means writing another profile; nothing else mentions GTA.
 */
export interface GameProfile {
  game: string;
  /** Category id -> what belongs in it. */
  categories: Record<string, string>;
  /** What happens all the time in this game, and so isn't a highlight. */
  routine: string;
  /** What a viewer of this game's clips stops scrolling for. */
  lookFor: string;
  /** How much each score counts. Loudness is deliberately not among them. */
  weights: Scores;
}

/** How promising the survey found something; only decides what is studied when there is too much. */
export const PROMISE = ["slight", "good", "great"] as const;

/** A stretch of the video that might be worth a clip. Not a verdict. */
export interface Candidate {
  start: number;
  end: number;
  /** What the survey thinks happens, or why it is worth a look. */
  lead: string;
  /** Index into PROMISE; -1 for a spot the survey said nothing about. */
  promise: number;
  source: "survey" | "signal";
}

/** An opinion on one moment. */
export interface Verdict {
  whatHappens: string;
  category: string;
  whyEntertaining: string;
  concerns: string;
  scores: Scores;
  worthPosting: boolean;
}

/** The judge's opinion, with the cut it wants. */
export interface Cut extends Verdict {
  /** Times of the frames that show the event itself. Empty = nothing to point to. */
  evidence: number[];
  start: number;
  moment: number;
  end: number;
}

/** The opinion of someone who only saw the finished cut. */
export interface Review extends Verdict {
  /** The clip shows how the event turns out. */
  complete: boolean;
  title: string;
  hook: string;
}

export interface Highlight extends Verdict {
  start: number;
  end: number;
  title: string;
  hook: string;
  score: number;
  /** Set when this must not be recommended: the reason, for a person to read. */
  rejected: string | null;
}
