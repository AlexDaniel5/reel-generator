const MAX_WORDS = 9;
const MIN_WORDS = 3;

/** Words that leave a phrase hanging when it stops on them ("linked to the"). */
const DANGLING = new Set(
  ("a an the this that these those my your his her its our their and or but nor so if when while " +
    "because as than of to in on at by for from with about into onto over under between is are was " +
    "were be been am has have had do does did can could will would shall should may might must not " +
    "just very really i you he she it we they who which what how there it's i'm we're you're they're " +
    "that's there's gonna").split(" "),
);

const bare = (word: string) => word.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}']/gu, "");

/**
 * Turn the opening words of a clip into an on-screen title. Spoken sentences are
 * often too long for one, so cut where a phrase ends rather than after a fixed
 * number of words, and mark the cut with an ellipsis.
 */
export function titleFrom(text: string): string {
  let words = text.trim().split(/\s+/).filter(Boolean);
  const cut = words.length > MAX_WORDS;
  if (cut) {
    words = words.slice(0, MAX_WORDS);
    const phraseEnd = words
      .map((w, i) => i >= MIN_WORDS - 1 && /[,;:.!?—–]$/.test(w))
      .lastIndexOf(true);
    if (phraseEnd >= 0) words = words.slice(0, phraseEnd + 1);
    while (words.length > MIN_WORDS && DANGLING.has(bare(words.at(-1)!))) words.pop();
  }

  const title = words.join(" ").replace(/[\s,;:.!—–-]+$/, "");
  if (!title) return "Highlight";
  // Auto-captions are all lower case; leave names like "iPhone" as they are.
  const first = title.split(" ", 1)[0]!;
  const cased = first === first.toLowerCase() ? title[0]!.toUpperCase() + title.slice(1) : title;
  return cut && !cased.endsWith("?") ? `${cased}…` : cased;
}
