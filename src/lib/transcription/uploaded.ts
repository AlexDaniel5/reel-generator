import type { TranscriptWord } from "@/types";
import { likeness, soundKey } from "./sound-alike";
import { isFiller, tokenKind } from "./tokens";
import type { TimeRange } from "./types";
import { voiceWithin } from "./voice";

/*
 * Subtitles that somebody made for a video know its names, and words too fast or
 * faint for a recognizer. But they are also shortened, reworded, late, or for
 * another cut of the video. So the sound decides: they are only used at all if they
 * agree with most of what is heard, and then only where the recognizer was unsure,
 * heard nothing, or heard something that sounds the same. When each word is spoken
 * always comes from the sound.
 */

/** The share of what was clearly heard that has to be in the subtitles too, */
const MIN_AGREEMENT = 0.75;
/** and the share of the subtitles that has to have been heard. Lower: that is where they help. */
const MIN_HEARD = 0.5;
/** With fewer words than this, agreement says nothing. */
const MIN_WORDS = 8;
/** How far a word may be from the time its subtitle is on screen. */
const MAX_APART_SEC = 0.7;
/** Below this the recognizer may well have misheard, */
const UNSURE = 0.7;
/** and below this it most likely did. */
const GUESSING = 0.5;
/** Two spellings this alike are the same word heard differently: "Javar", "Jafar". */
const ALIKE = 0.6;
/** Nobody says more than this many words in a second. */
const MAX_WORDS_PER_SEC = 12;

/** Seconds between a moment and the subtitle that holds a word. */
function apart(at: number, word: TranscriptWord): number {
  const [from, to] = word.shown ?? [word.start, word.end];
  return Math.max(0, from - at, at - to);
}

const plain = (text: string) => text.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}']/gu, "");
/** How long it takes to say something, unhurried. */
const natural = (words: TranscriptWord[]) =>
  words.reduce((sum, w) => sum + 0.15 + 0.07 * plain(w.text).length, 0);
const joined = (words: TranscriptWord[]) => words.map((w) => w.text).join(" ");

/** Pairs of the same word in both lists, in order: the longest such list that keeps time. */
function samePlaces(heard: TranscriptWord[], uploaded: TranscriptWord[]): [number, number][] {
  const h = heard.map((w) => plain(w.text));
  const u = uploaded.map((w) => plain(w.text));
  const same = (i: number, j: number) =>
    h[i] === u[j] && apart(heard[i]!.start, uploaded[j]!) <= MAX_APART_SEC;
  const best = Array.from({ length: h.length + 1 }, () => new Float64Array(u.length + 1));
  for (let i = h.length - 1; i >= 0; i--) {
    for (let j = u.length - 1; j >= 0; j--) {
      // Of equally long lists, the one whose words are closest in time.
      const match = same(i, j)
        ? 1 - Math.abs(heard[i]!.start - uploaded[j]!.start) / 100 + best[i + 1]![j + 1]!
        : 0;
      best[i]![j] = Math.max(match, best[i + 1]![j]!, best[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < h.length && j < u.length; ) {
    if (best[i]![j] === best[i + 1]![j]) i++;
    else if (best[i]![j] === best[i]![j + 1]) j++;
    else pairs.push([i++, j++]);
  }
  return pairs;
}

/** When words said from `start` on are over: as their subtitle goes, or after an unhurried time. */
function over(words: TranscriptWord[], start: number, latest: number): number {
  const goes = words[words.length - 1]!.shown?.[1] ?? Infinity;
  const soonest = start + words.length / MAX_WORDS_PER_SEC;
  return Math.min(latest, start + natural(words), Math.max(goes, soonest));
}

/** Give words the time between two moments, longer words more of it. */
function spreadOver(words: TranscriptWord[], { start, end }: TimeRange): TranscriptWord[] {
  const weights = words.map((w) => 2 + plain(w.text).length);
  const total = weights.reduce((a, b) => a + b, 0);
  let at = start;
  return words.map((w, i) => {
    const from = at;
    at += ((end - start) * weights[i]!) / total;
    return { text: w.text, start: +from.toFixed(3), end: +at.toFixed(3) };
  });
}

/** The same for words from several subtitles, each of which has its own time if there is room. */
function spreadBySubtitle(words: TranscriptWord[], place: TimeRange): TranscriptWord[] {
  const subtitles: TranscriptWord[][] = [];
  for (const w of words) {
    const last = subtitles[subtitles.length - 1];
    if (last && last[0]!.shown?.[0] === w.shown?.[0]) last.push(w);
    else subtitles.push([w]);
  }
  const fits = subtitles.every(([w]) => w!.shown && w!.shown[0] >= place.start - 0.3 && w!.shown[1] <= place.end + 0.3);
  if (subtitles.length === 1 || !fits) return spreadOver(words, place);
  return subtitles.flatMap((list) => {
    const start = Math.max(place.start, list[0]!.shown![0]);
    return spreadOver(list, { start, end: over(list, start, Math.min(place.end, list[0]!.shown![1])) });
  });
}

/**
 * An uploaded word as it should be written here. Subtitles typed in capitals, or
 * without any, don't tell which words have one; what was heard does.
 */
function written(word: string, heard: string | undefined, trustCase: boolean): string {
  let text = word.replace(/[\u2669-\u266c]/g, "");
  if (!trustCase) text = text.toLowerCase().replace(/^(\P{L}*)i(?=\P{L}|$)/u, "$1I");
  const capital = heard !== undefined && /^\P{L}*\p{Lu}/u.test(heard);
  return capital ? text.replace(/\p{L}/u, (c) => c.toUpperCase()) : text;
}

/** What was heard, corrected by the video's own subtitles where they can be trusted. */
export function correctedByUploaded(
  heard: TranscriptWord[],
  subtitles: TranscriptWord[],
  range: TimeRange,
  voice: TimeRange[] = [],
): TranscriptWord[] {
  const uploaded = subtitles.filter(
    (w) => w.end > range.start && w.start < range.end && tokenKind(w.text) === "speech" && plain(w.text),
  );
  if (heard.length === 0 || uploaded.length < MIN_WORDS) return heard;
  const pairs = samePlaces(heard, uploaded);
  const clear = (w: TranscriptWord) => (w.confidence ?? 1) >= UNSURE && !isFiller(w.text);
  const agreed = pairs.filter(([i]) => clear(heard[i]!)).length / Math.max(1, heard.filter(clear).length);
  if (agreed < MIN_AGREEMENT || pairs.length < MIN_HEARD * uploaded.length) return heard;

  const letters = uploaded.map((w) => w.text).join("").replace(/[^\p{L}]/gu, "");
  const capitals = letters.replace(/[^\p{Lu}]/gu, "").length / Math.max(1, letters.length);
  const trustCase = capitals > 0 && capitals < 0.5;

  const out: TranscriptWord[] = [];
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...pairs, [heard.length, uploaded.length] as const]) {
    const ours = heard.slice(i, nextI);
    const theirs = uploaded.slice(j, nextJ);
    const before = out[out.length - 1]?.end ?? range.start;
    const after = heard[nextI]?.start ?? range.end;
    const between = settle(ours, theirs, { start: before, end: after }, voice, trustCase);
    const last = out[out.length - 1];
    if (last && between.interrupts && !/[.!?\u2026]/.test(last.text)) {
      out[out.length - 1] = { ...last, text: `${last.text.replace(/[,;:]$/, "")}\u2026` };
    }
    out.push(...between.words);
    if (nextI < heard.length) out.push(heard[nextI]!);
    i = nextI + 1;
    j = nextJ + 1;
  }
  return out;
}

/** When words can have been said, going by the subtitles they are from. */
function window(words: TranscriptWord[]): TimeRange {
  const last = words[words.length - 1]!;
  return {
    start: (words[0]!.shown?.[0] ?? words[0]!.start) - MAX_APART_SEC,
    end: (last.shown?.[1] ?? last.end) + MAX_APART_SEC,
  };
}

interface Settled {
  words: TranscriptWord[];
  /** They begin a sentence before the one in front of them could be finished. */
  interrupts?: boolean;
}

/** Between two words both agree on, `ours` was heard and `theirs` is written. Which is it? */
function settle(
  ours: TranscriptWord[],
  theirs: TranscriptWord[],
  room: TimeRange,
  voice: TimeRange[],
  trustCase: boolean,
): Settled {
  // Whoever wrote the rest down didn't hear this. If the recognizer wasn't sure either, it's noise.
  if (theirs.length === 0) return ours.some((w) => (w.confidence ?? 1) < GUESSING) ? { words: [] } : { words: ours };
  if (ours.length === 0) return missed(theirs, room, voice, trustCase);

  const sure = ours.every((w) => (w.confidence ?? 1) >= UNSURE);
  const alike =
    soundKey(joined(ours)) === soundKey(joined(theirs)) ||
    likeness(joined(ours), joined(theirs)) >= ALIKE;
  if (sure && !alike) return { words: ours };

  const oneToOne = ours.length === theirs.length;
  const texts = theirs.map((w, k) => ({
    ...w,
    text: written(w.text, oneToOne || k === 0 ? ours[k]!.text : undefined, trustCase),
  }));
  if (oneToOne && ours.every((w, k) => apart(w.start, theirs[k]!) <= MAX_APART_SEC)) {
    return { words: ours.map((w, k) => ({ ...w, text: texts[k]!.text })) };
  }
  // The time ours had, as far as the subtitle allows, and more if that is too short to say it in.
  const { start: earliest, end: latest } = window(theirs);
  const need = theirs.length / MAX_WORDS_PER_SEC;
  let start = Math.max(ours[0]!.start, earliest);
  let end = Math.min(ours[ours.length - 1]!.end, latest);
  if (end - start < need) end = Math.min(room.end, start + need);
  if (end - start < need) start = Math.max(room.start, end - need);
  if (end - start < need * 0.8) return { words: ours };
  return { words: spreadOver(texts, { start, end: over(theirs, start, end) }) };
}

/** Written words that weren't heard at all, if somebody speaks for long enough there. */
function missed(
  theirs: TranscriptWord[],
  room: TimeRange,
  voice: TimeRange[],
  trustCase: boolean,
): Settled {
  const fitted = (words: TranscriptWord[]) => {
    const { start, end } = window(words);
    const from = Math.max(room.start, start);
    const to = Math.min(room.end, end);
    let spoken = voice.filter((v) => v.end > from && v.start < to);
    // A recording that is played doesn't pass for a voice. But subtitles with a time of
    // their own in the gap, right before and after it, are right about it as well.
    const need = words.length / MAX_WORDS_PER_SEC;
    const own = { start: start + MAX_APART_SEC, end: end - MAX_APART_SEC };
    if (voiceWithin({ start: from, end: to }, spoken) < need && own.start >= room.start && own.end <= room.end) {
      spoken = [own];
    }
    if (spoken.length === 0) return null;
    const place = {
      start: Math.max(from, spoken[0]!.start),
      end: Math.min(to, spoken[spoken.length - 1]!.end),
    };
    if (voiceWithin(place, spoken) < need) return null;
    return { start: place.start, end: over(words, place.start, place.end) };
  };
  // When people talk over each other not everything fits. Then only whole sentences.
  const cuts = theirs.flatMap((w, k) => (/[.!?]["')\]]*$/.test(w.text) ? [k + 1] : []));
  const choices = [
    { words: theirs, interrupts: false },
    ...cuts.map((k) => ({ words: theirs.slice(k), interrupts: true })),
    ...cuts.map((k) => ({ words: theirs.slice(0, k), interrupts: false })),
  ]
    .filter((c) => c.words.length > 0)
    .sort((a, b) => b.words.length - a.words.length);
  for (const { words, interrupts } of choices) {
    const place = fitted(words);
    if (!place) continue;
    const texts = words.map((w) => ({ ...w, text: written(w.text, undefined, trustCase) }));
    return { words: spreadBySubtitle(texts, place), interrupts };
  }
  return { words: [] };
}
