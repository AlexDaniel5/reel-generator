import { z } from "zod/v4";
import type { Sentence } from "@/lib/ai/narrative";
import type { VisionModel } from "@/lib/vision";
import type { Sheet } from "./frames";
import { categoryGuide, categoryShape, SCALE, scoresShape, timeStamp } from "./shapes";
import { speechBetween } from "./speech";
import { parseStamp, stamp } from "./time";
import type { Candidate, Cut, GameProfile } from "./types";

export const JUDGE_GRID = { frameWidth: 640, cols: 3, rows: 2 };
const MAX_FRAMES = 36;
const LEAD_IN = 12; // seconds shown before the noted moment, to find its setup
const TAIL = 8; // and after, to find its outcome

/** What to show the model for one candidate: more than the clip, so it can choose the cut. */
export function judgeWindow(c: Candidate, durationSec: number): { start: number; end: number; step: number } {
  const start = Math.max(0, Math.floor(c.start - LEAD_IN));
  const end = Math.min(durationSec, Math.ceil(c.end + TAIL));
  return { start, end, step: Math.max(1, (end - start) / MAX_FRAMES) };
}

// Field order matters: the model writes down what it sees before it judges it.
const shapeFor = (profile: GameProfile) =>
  z.object({
    observations: z.string().describe("What visibly changes from frame to frame, with times. Facts only."),
    whatHappens: z.string().describe("One or two plain sentences: who does what, and what comes of it"),
    evidence: z.array(timeStamp("a frame that shows the event itself")).describe("Up to 4. Empty if no frame shows it."),
    clipStart: timeStamp("the latest start that still makes sense"),
    keyInstant: timeStamp("when the event happens"),
    clipEnd: timeStamp("just after the outcome or reaction lands"),
    category: categoryShape(profile),
    whyEntertaining: z.string().describe("What a stranger would enjoy, or 'Nothing in particular'"),
    concerns: z.string().describe("The strongest argument against posting it, in one sentence"),
    scores: scoresShape,
    worthPosting: z.boolean().describe("Would a creator with high standards post this?"),
  });

function instructions(profile: GameProfile): string {
  return [
    `You decide which moments of ${profile.game} footage get posted as short vertical videos. Your channel is known for posting little and only good things, so most of what you review is turned down.`,
    "You see frames in time order, left to right then top to bottom. The yellow number on each frame is its time in the video (m:ss).",
    "",
    `Worth posting: ${profile.lookFor}.`,
    `Ordinary, so not worth posting by itself: ${profile.routine}. One of these only counts when something about it is unusual, ironic or funny.`,
    "",
    SCALE,
    "The scout's note is a guess and may be wrong. Trust the frames. If they don't show the event, say so and turn it down.",
    "Loudness is not entertainment. Funny speech over dull footage scores low on visual interest; a great silent moment can score high.",
    "",
    categoryGuide(profile),
    "You are shown more footage than the clip needs. Choose the cut first: start where a stranger can follow it, skip dead time, menus and loading screens, and never stop before the outcome is seen. Usually 10 to 35 seconds. Then judge only that cut; what lies outside it doesn't count against it.",
    "If the footage holds two separate events, choose the better one and describe only that one.",
  ].join("\n");
}

/** Take a close look at one candidate: what is it, is it any good, and where would the clip start and end? */
export async function judgeCandidate(
  model: VisionModel,
  profile: GameProfile,
  candidate: Candidate,
  window: { start: number; end: number; step: number },
  sheets: Sheet[],
  sentences: Sentence[],
  title: string,
): Promise<Cut> {
  const answer = await model.ask({
    system: instructions(profile),
    images: sheets.map((s) => s.file),
    prompt: [
      `Video title: ${title}`,
      `Frames from ${stamp(window.start)} to ${stamp(window.end)}, about one every ${window.step.toFixed(1)} seconds.`,
      `Scout's note for ${stamp(candidate.start)}-${stamp(candidate.end)}: ${candidate.lead}`,
      "",
      "Speech:",
      speechBetween(sentences, window.start, window.end),
    ].join("\n"),
    schema: shapeFor(profile),
    maxTokens: 2_000,
  });

  const shown = (t: string) => {
    const v = parseStamp(t);
    return v !== null && v >= window.start - 1 && v <= window.end + 1 ? v : null;
  };
  let start = shown(answer.clipStart) ?? candidate.start;
  let end = shown(answer.clipEnd) ?? candidate.end;
  if (end <= start) ({ start, end } = candidate); // contradictory; use the scout's times
  return {
    whatHappens: answer.whatHappens.trim(),
    evidence: answer.evidence.flatMap((t) => shown(t) ?? []),
    category: answer.category,
    whyEntertaining: answer.whyEntertaining.trim(),
    concerns: answer.concerns.trim(),
    scores: answer.scores,
    worthPosting: answer.worthPosting,
    start,
    moment: Math.min(end, Math.max(start, shown(answer.keyInstant) ?? (start + end) / 2)),
    end,
  };
}
