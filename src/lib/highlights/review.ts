import { z } from "zod/v4";
import type { Sentence } from "@/lib/ai/narrative";
import type { VisionModel } from "@/lib/vision";
import type { Sheet } from "./frames";
import { categoryGuide, categoryShape, SCALE, scoresShape } from "./shapes";
import { speechBetween } from "./speech";
import { stamp } from "./time";
import type { GameProfile, Review } from "./types";

const MAX_FRAMES = 36;

/** Exactly the clip, at up to four frames a second. */
export function reviewWindow(cut: { start: number; end: number }): { start: number; end: number; step: number } {
  return { ...cut, step: Math.max(0.25, (cut.end - cut.start) / MAX_FRAMES) };
}

const shapeFor = (profile: GameProfile) =>
  z.object({
    seen: z.string().describe("What happens, step by step, with times. Say what touches what, and who does what on purpose or by accident."),
    whatHappens: z.string().describe("The clip in one or two plain sentences, including how it ends. Only what you saw or heard."),
    complete: z.boolean().describe("Is the outcome of the event shown before the clip ends?"),
    category: categoryShape(profile),
    whyEntertaining: z.string().describe("What a stranger would enjoy, or 'Nothing in particular'"),
    concerns: z.string().describe("The main reason people would scroll past, in one sentence"),
    scores: scoresShape,
    worthPosting: z.boolean().describe("Would you post it?"),
    title: z.string().describe("Up to 8 words naming what happens. Plain and true."),
    hook: z.string().describe("Up to 10 words of on-screen text that sets it up without giving it away. Plain and true."),
  });

/**
 * A second opinion from a viewer who gets only the finished cut. It isn't told
 * what the first look concluded, so a misreading isn't passed on, and what it
 * describes is what people will actually see.
 */
export async function reviewCut(
  model: VisionModel,
  profile: GameProfile,
  window: { start: number; end: number; step: number },
  sheets: Sheet[],
  sentences: Sentence[],
): Promise<Review> {
  const answer = await model.ask({
    system: [
      `You run a channel of short vertical videos about ${profile.game}. Someone sends you a finished clip. You see it as frames in time order, left to right then top to bottom; the yellow number is the time (m:ss).`,
      "First work out what really happens, frame by frame. A jump to another place, a menu or a loading screen is an edit, not an event. If something is unclear, leave it out instead of guessing.",
      "Then decide whether to post it. You have far more clips than you can post, so an ordinary one is a no.",
      "",
      `What works: ${profile.lookFor}.`,
      `What people scroll past: ${profile.routine}. One of these only works when something about it is unusual, ironic or funny.`,
      "",
      SCALE,
      categoryGuide(profile),
      "Titles and hooks: no emojis, no hashtags, no words like insane, hilarious, epic or watch.",
    ].join("\n"),
    images: sheets.map((s) => s.file),
    prompt: [
      `The clip runs from ${stamp(window.start)} to ${stamp(window.end)}, one frame every ${window.step.toFixed(2)} seconds.`,
      "",
      "Speech:",
      speechBetween(sentences, window.start, window.end),
    ].join("\n"),
    schema: shapeFor(profile),
    maxTokens: 2_000,
  });
  return {
    ...answer,
    whatHappens: answer.whatHappens.trim(),
    whyEntertaining: answer.whyEntertaining.trim(),
    concerns: answer.concerns.trim(),
    title: answer.title.trim(),
    hook: answer.hook.trim(),
  };
}
