import type { Sentence } from "@/lib/ai/narrative";
import { stamp } from "./time";

/** What was said in a stretch of the video, one timestamped line per sentence. */
export function speechBetween(sentences: Sentence[], start: number, end: number): string {
  const lines = sentences
    .filter((s) => s.end > start && s.start < end)
    .map((s) => `[${stamp(s.start)}] ${s.text}`);
  return lines.length > 0 ? lines.join("\n") : "(no speech was transcribed here)";
}
