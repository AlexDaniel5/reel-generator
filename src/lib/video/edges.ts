import type { TimeRange } from "@/lib/transcription/types";
import { tokenKind } from "@/lib/transcription/tokens";
import type { TranscriptWord } from "@/types";
import { endsSentence } from "./caption-cues";

/*
 * Clips are cut at round numbers, or where rough captions said that a sentence ends. This
 * moves the cuts by a little, so that they don't go through a word.
 */

/** No edge moves further than this: it's still the clip that was asked for. */
export const MAX_MOVE_SEC = 0.9;
/** A word dies away after the recognizer has it end. */
const TAIL = 0.2;
/** And it starts with a breath, or lips opening. */
const LEAD = 0.06;
/** Keep so far away from a word that isn't part of the clip. */
const APART = 0.03;
/** After a silence like this something new begins. */
const PAUSE = 0.6;

/** Where to really cut a clip, given all the words in and around it. */
export function settleEdges(words: TranscriptWord[], clip: TimeRange, durationSec: number): TimeRange {
  const spoken = words.filter((w) => tokenKind(w.text) === "speech").sort((a, b) => a.start - b.start);
  /** Whether the word at `i` has nothing to do with the one before it. */
  const opens = (i: number) => {
    const [before, word] = [spoken[i - 1], spoken[i]!];
    return !before || endsSentence(before.text) || word.start - before.end > PAUSE;
  };
  const inside = (w: TranscriptWord) =>
    (Math.min(w.end, clip.end) - Math.max(w.start, clip.start)) / Math.max(0.01, w.end - w.start);

  let { start, end } = clip;
  const first = spoken.findIndex((w) => w.end > clip.start);
  const cut = spoken[first];
  if (cut && cut.start - LEAD < clip.start) {
    const before = spoken[first - 1]?.end ?? 0;
    // The last bit of something that was said before the clip is better left out.
    if (inside(cut) < 0.5 && !opens(first)) {
      start = Math.min(cut.end, (spoken[first + 1]?.start ?? Infinity) - APART);
    } else {
      start = Math.min(clip.start, Math.max(before, cut.start - LEAD));
    }
  }

  const last = spoken.filter((w) => w.start < clip.end).length - 1;
  const final = spoken[last];
  if (final && final.end + TAIL > clip.end && last >= first) {
    const next = spoken[last + 1]?.start ?? Infinity;
    // Neither should it end with the first bit of something that isn't in it.
    if (inside(final) < 0.5 && opens(last) && last > first) {
      end = Math.max(spoken[last - 1]!.end, final.start - APART);
    } else {
      end = Math.max(Math.min(clip.end, next), final.end, Math.min(final.end + TAIL, next - APART));
    }
  }

  start = Math.max(0, clip.start - MAX_MOVE_SEC, Math.min(start, clip.start + MAX_MOVE_SEC));
  end = Math.max(clip.end - MAX_MOVE_SEC, Math.min(end, clip.end + MAX_MOVE_SEC));
  if (durationSec > 0) end = Math.min(end, Math.max(durationSec, clip.start));
  if (end - start < Math.min(1, clip.end - clip.start)) return clip;
  return { start: +start.toFixed(3), end: +end.toFixed(3) };
}

/** What somebody who set the times should know about it, if it's enough to notice. */
export function noteOnEdges(asked: TimeRange, settled: TimeRange): string | null {
  const later = settled.end - asked.end;
  const earlier = asked.start - settled.start;
  const notes = [
    earlier >= 0.25 ? `Starts ${earlier.toFixed(1)} s earlier, so the first word is whole.` : "",
    later >= 0.25 ? `Ends ${later.toFixed(1)} s later, so the last word is whole.` : "",
  ];
  return notes.filter(Boolean).join(" ") || null;
}
