import type { TranscriptWord } from "@/types";
import { soundKey } from "./sound-alike";

/*
 * "Jon Hamm" and "John Ham" sound the same, so no recognizer can tell them apart by
 * listening. The video's title, description and tags often spell its names. A name
 * is only respelled when it sounds exactly like one that is written there; that a
 * video is about somebody is no reason to turn a similar name into theirs.
 */

/** The longest name looked for, in words. */
const MAX_NAME_WORDS = 4;
/** One word on its own has to be this long: "Marc" in a title doesn't rename every Mark. */
const MIN_SINGLE_LETTERS = 6;

const letters = (text: string) => text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const withoutPossessive = (text: string) => text.replace(/['’]s$/i, "");
const isCapitalized = (text: string) => /^\p{Lu}/u.test(letters(text));
const endsSentence = (text: string) => /[.!?…]["')\]”’]*$/.test(text);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Every run of words in `about` that could be a name of `size` words, by its sound. */
function namesBySound(about: string, size: number): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const line of about.split(/[\n,|/()[\]"“”:;!?#]+|\.\s|\s[-–—]\s/)) {
    const words = line.split(/\s+/).map((w) => withoutPossessive(letters(w))).filter(Boolean);
    for (let i = 0; i + size <= words.length; i++) {
      const name = words.slice(i, i + size);
      if (!name.every((w) => /^[\p{L}'’.-]+$/u.test(w))) continue;
      // Tags are often in small letters. A full name can be recognized all the same.
      if (size === 1 && !isCapitalized(name[0]!)) continue;
      const key = name.map(soundKey).join(" ");
      const spellings = found.get(key) ?? new Set();
      const capitalized = name.map((w) => w.replace(/^\p{Ll}/u, (c) => c.toUpperCase())).join(" ");
      if (![...spellings].some((s) => same(s, capitalized))) spellings.add(capitalized);
      found.set(key, spellings);
    }
  }
  return found;
}

/** `words`, with names spelled the way the video's own page spells them. */
export function respellNames(words: TranscriptWord[], about: string): TranscriptWord[] {
  if (!about.trim()) return words;
  const known = Array.from({ length: MAX_NAME_WORDS + 1 }, (_, size) =>
    size === 0 ? new Map<string, Set<string>>() : namesBySound(about, size),
  );
  const out = [...words];
  for (let i = 0; i < words.length; ) {
    // A name is a run of capitalized words. All of it has to match, or it is another name.
    let end = i;
    while (end < words.length && isCapitalized(words[end]!.text)) {
      end++;
      if (/[,;:.!?…]["')\]”’]*$/.test(words[end - 1]!.text)) break;
    }
    if (end === i) {
      i++;
      continue;
    }
    // The first word of a sentence has a capital whatever it is.
    const opensSentence = i === 0 || endsSentence(words[i - 1]!.text);
    for (const from of opensSentence && end - i > 1 ? [i, i + 1] : [i]) {
      const run = words.slice(from, end);
      if (run.length > MAX_NAME_WORDS) continue;
      const heard = run.map((w) => withoutPossessive(letters(w.text)));
      if (run.length === 1) {
        if (opensSentence && from === i) continue;
        if (heard[0]!.length < MIN_SINGLE_LETTERS) continue;
      }
      const spellings = known[run.length]!.get(heard.map(soundKey).join(" "));
      // Written in two ways, or already as it is heard: nothing to correct.
      if (!spellings || spellings.size !== 1) continue;
      const name = [...spellings][0]!.split(" ");
      run.forEach((w, k) => {
        if (!same(name[k]!, heard[k]!)) {
          out[from + k] = { ...w, text: w.text.replace(heard[k]!, name[k]!) };
        }
      });
      break;
    }
    i = end;
  }
  return out;
}
