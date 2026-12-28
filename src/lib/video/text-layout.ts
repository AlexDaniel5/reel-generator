import { textWidth, typeMetrics, type FontWeight } from "./fonts";

export interface FittedText {
  lines: string[];
  fontSize: number;
}

export interface FitBox {
  maxWidth: number;
  maxHeight: number;
  weight: FontWeight;
  /** Preferred (largest) and smallest acceptable font size. */
  fontSize: number;
  minFontSize: number;
  /** Shrink before using more lines than this. */
  preferredLines: number;
}

/** Break a word that is wider than a whole line (a URL, say) into pieces. */
function splitLongWord(word: string, width: (s: string) => number, maxWidth: number): string[] {
  const parts: string[] = [];
  let part = "";
  for (const ch of word) {
    if (part && width(part + ch) > maxWidth) {
      parts.push(part);
      part = "";
    }
    part += ch;
  }
  if (part) parts.push(part);
  return parts;
}

/** Fewest lines that fit, filled greedily. */
function greedyWrap(words: string[], width: (s: string) => number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const word of words) {
    const last = lines[lines.length - 1];
    if (last !== undefined && width(`${last} ${word}`) <= maxWidth) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else {
      lines.push(word);
    }
  }
  return lines;
}

/**
 * Same number of lines as the greedy wrap, but evened out so the last line
 * isn't left holding one word: find the narrowest width that still needs no
 * extra line.
 */
function balancedWrap(words: string[], width: (s: string) => number, maxWidth: number): string[] {
  const greedy = greedyWrap(words, width, maxWidth);
  if (greedy.length < 2) return greedy;
  let lo = Math.max(...words.map(width));
  let hi = maxWidth;
  while (hi - lo > 2) {
    const mid = (lo + hi) / 2;
    if (greedyWrap(words, width, mid).length <= greedy.length) hi = mid;
    else lo = mid;
  }
  return greedyWrap(words, width, hi);
}

/**
 * Lay text out so all of it is visible inside a box: as large as possible up to
 * the preferred size, in balanced lines. Text is only ever shortened (with an
 * ellipsis) when it can't fit at the smallest size on as many lines as the box
 * holds.
 */
export function fitText(text: string, box: FitBox): FittedText {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { lines: [], fontSize: box.fontSize };

  const layout = (size: number, breakWords: boolean): string[] | null => {
    const width = (s: string) => textWidth(s, size, box.weight);
    const pieces = breakWords
      ? words.flatMap((w) => splitLongWord(w, width, box.maxWidth))
      : words;
    if (pieces.some((w) => width(w) > box.maxWidth)) return null;
    return balancedWrap(pieces, width, box.maxWidth);
  };

  const attempts = [
    { maxLines: box.preferredLines, breakWords: false },
    { maxLines: Infinity, breakWords: false },
    { maxLines: Infinity, breakWords: true },
  ];
  for (const { maxLines, breakWords } of attempts) {
    for (let size = box.fontSize; size >= box.minFontSize; size -= 2) {
      const lines = layout(size, breakWords);
      const height = (lines?.length ?? 0) * typeMetrics(size, box.weight).lineStep;
      if (lines && lines.length <= maxLines && height <= box.maxHeight) {
        return { lines, fontSize: size };
      }
    }
  }

  const size = box.minFontSize;
  const width = (s: string) => textWidth(s, size, box.weight);
  const pieces = words.flatMap((w) => splitLongWord(w, width, box.maxWidth));
  const lines = greedyWrap(pieces, width, box.maxWidth).slice(
    0,
    Math.max(1, Math.floor(box.maxHeight / typeMetrics(size, box.weight).lineStep)),
  );
  let last = lines[lines.length - 1]!;
  while (last && width(`${last}\u2026`) > box.maxWidth) last = last.slice(0, -1);
  lines[lines.length - 1] = `${last.trimEnd()}\u2026`;
  return { lines, fontSize: size };
}
