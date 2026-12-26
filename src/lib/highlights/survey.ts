import { z } from "zod/v4";
import type { Sentence } from "@/lib/ai/narrative";
import { logger } from "@/lib/logger";
import { UnusableAnswer, type VisionModel } from "@/lib/vision";
import type { Sheet } from "./frames";
import { timeStamp } from "./shapes";
import { speechBetween } from "./speech";
import { parseStamp, stamp } from "./time";
import { PROMISE, type Candidate, type GameProfile } from "./types";

/** Seconds between survey frames, and how much video one request covers. */
export const SURVEY_STEP = 2;
export const SURVEY_GRID = { frameWidth: 448, cols: 3, rows: 2 };
export const SHEETS_PER_WINDOW = 5; // one minute

const Answer = z.object({
  summary: z.string().describe("One sentence: what the player is doing in this part of the video"),
  moments: z
    .array(
      z.object({
        start: timeStamp("where the setup begins"),
        end: timeStamp("after the outcome is seen"),
        whatHappens: z.string().describe("The specific event, as seen in the frames"),
        promise: z.enum(PROMISE).describe("How likely a stranger is to enjoy it as a clip"),
      }),
    )
    .describe("At most 5"),
});

function instructions(profile: GameProfile): string {
  return [
    `You scout ${profile.game} footage for moments that could become a short vertical video.`,
    "You see frames in time order, left to right then top to bottom. The yellow number on each frame is its time in the video (m:ss).",
    "",
    `Note: ${profile.lookFor}.`,
    `Do not note: ${profile.routine}. Those are normal in this game.`,
    "",
    "Compare neighbouring frames to work out what happened between them: a character suddenly on the ground, a vehicle on its side, a person who appeared or vanished.",
    "Use the speech to understand what the player wanted and how it turned out. Speech alone is not an event, and an event can happen in silence.",
    "Most minutes contain nothing worth noting. An empty list is a good answer. Never invent something you cannot point to in a frame.",
  ].join("\n");
}

/** Look over the whole video, a minute at a time, and list what might be worth a clip. */
export async function surveyVideo(
  model: VisionModel,
  profile: GameProfile,
  sheets: Sheet[],
  sentences: Sentence[],
  context: { title: string; durationSec: number },
  onProgress: (watchedSec: number) => Promise<void> | void,
): Promise<{ candidates: Candidate[]; skipped: number }> {
  const candidates: Candidate[] = [];
  let story = "(this is the start)";
  let skipped = 0;
  const system = instructions(profile);

  for (let i = 0; i < sheets.length; i += SHEETS_PER_WINDOW) {
    const window = sheets.slice(i, i + SHEETS_PER_WINDOW);
    const start = window[0]!.times[0]!;
    const end = Math.min(context.durationSec, window.at(-1)!.times.at(-1)! + SURVEY_STEP);
    try {
      const answer = await model.ask({
        system,
        images: window.map((s) => s.file),
        prompt: [
          `Video title: ${context.title}`,
          `Just before this part: ${story}`,
          `This part runs from ${stamp(start)} to ${stamp(end)}, one frame every ${SURVEY_STEP} seconds.`,
          "",
          "Speech:",
          speechBetween(sentences, start, end),
        ].join("\n"),
        schema: Answer,
        maxTokens: 1_200,
      });
      story = answer.summary;
      for (const m of answer.moments) {
        const from = parseStamp(m.start);
        const to = parseStamp(m.end);
        // A time outside the frames it was shown isn't an observation.
        if (from === null || to === null || to < from || to < start - 5 || from > end + 5) continue;
        candidates.push({
          start: Math.max(0, from),
          end: Math.min(context.durationSec, Math.max(to, from + 2)),
          lead: m.whatHappens,
          promise: PROMISE.indexOf(m.promise),
          source: "survey",
        });
      }
    } catch (e) {
      // One unreadable minute shouldn't cost the rest of the video.
      if (!(e instanceof UnusableAnswer)) throw e;
      skipped++;
      logger.warn("survey window skipped", { start, end, cause: e.message });
    }
    await onProgress(end);
  }
  return { candidates, skipped };
}

const SAME_EVENT_GAP = 8; // seconds between notes that are probably one story
const LONGEST_STRETCH = 40; // a longer one can't be shown in enough detail

/** Join notes about the same event, keep the most promising, in time order. */
export function pickCandidates(notes: Candidate[], max: number): Candidate[] {
  const merged: Candidate[] = [];
  for (const c of [...notes].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    // A crash and the reaction to it are often noted separately.
    if (last && c.start <= last.end + SAME_EVENT_GAP && Math.max(c.end, last.end) - last.start <= LONGEST_STRETCH) {
      last.end = Math.max(last.end, c.end);
      if (c.promise > last.promise) last.promise = c.promise;
      last.lead = `${last.lead} ${c.lead}`;
    } else merged.push({ ...c });
  }
  return merged
    .sort((a, b) => b.promise - a.promise)
    .slice(0, max)
    .sort((a, b) => a.start - b.start);
}
