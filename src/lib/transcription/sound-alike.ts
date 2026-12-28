/*
 * Whether two spellings are said the same way. English only, and deliberately
 * rough: it is used to choose between spellings, never to come up with one.
 */

const RULES: [RegExp, string][] = [
  [/^[kgp]n/, "n"],
  [/^wr/, "r"],
  [/^wh/, "w"],
  [/^ps/, "s"],
  [/^x/, "s"],
  [/sch/g, "sk"],
  [/tch|ch/g, "C"],
  [/sh/g, "S"],
  [/ph/g, "f"],
  [/th/g, "T"],
  [/gh(?=t|$)/g, ""],
  [/gh/g, "g"],
  [/ck/g, "k"],
  [/c(?=[eiy])/g, "s"],
  [/[cq]/g, "k"],
  [/x/g, "ks"],
  [/z/g, "s"],
  [/mb$/, "m"],
  [/(.)\1+/g, "$1"],
  [/h(?![aeiouy])/g, ""], // "John", "Sarah"
  [/(?<=[^aeiouy])e$/, ""], // "Anne"
];

/** A code that spellings of the same sound share: "Jon Hamm" and "John Ham". */
export function soundKey(text: string): string {
  let s = text.normalize("NFD").toLowerCase().replace(/[^a-z]/g, "");
  for (const [pattern, to] of RULES) s = s.replace(pattern, to);
  // Unstressed vowels are spelled in any way ("Ferrell", "Farrell"); the first one isn't.
  let first = true;
  return s.replace(/[aeiouy]+/g, (vowels) => {
    const v = first ? { e: "a", y: "i" }[vowels[0]!] ?? vowels[0]! : "a";
    first = false;
    return v;
  });
}

/** Edits needed to turn one list into the other. */
function distance<T>(a: ArrayLike<T>, b: ArrayLike<T>): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

/** From 0 (nothing alike) to 1 (the same letters). */
export function likeness(a: string, b: string): number {
  const [x, y] = [a, b].map((s) => s.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, ""));
  const longest = Math.max(x!.length, y!.length);
  return longest === 0 ? 0 : 1 - distance(x!, y!) / longest;
}
