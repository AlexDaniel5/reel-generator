/**
 * Caption tracks mix spoken words with annotations: sound descriptions
 * ("[Music]", "♪"), audience reactions ("[Laughter]"), and speaker-change
 * markers (">>"). They matter to different consumers - a reaction is a reason
 * to hold a clip a beat longer, but none of them belong in burned-in captions -
 * so classify them in one place.
 */
export type TokenKind = "speech" | "reaction" | "sound" | "speaker";

/** YouTube replaces profanity in auto-captions with this. It stands for a
 *  spoken word, so it is speech, not a sound description. */
export const CENSORED_WORD = "[__]";

const REACTION = /laugh|applau|cheer|gasp|clap|chuckl|giggl/i;

export function tokenKind(token: string): TokenKind {
  const t = token.trim();
  if (t === CENSORED_WORD) return "speech";
  if (/^>{2,}$/.test(t)) return "speaker"; // a lone dash is just punctuation
  if (/^[♪♫#]+$/.test(t)) return "sound";
  if (/^[[(].*[\])][.,!?]?$/.test(t)) return REACTION.test(t) ? "reaction" : "sound";
  return "speech";
}

/** A sound made while thinking ("uh"), or a word broken off ("wh-"). */
export function isFiller(token: string): boolean {
  return (
    /^(u+h+|u+m+|uhm+|erm?)[.,\u2026-]*$/i.test(token) ||
    /^(\p{Ll}{1,3}-|[b-hj-np-z])$/u.test(token)
  );
}

/** Split caption text into tokens, keeping a bracketed annotation in one piece. */
export function tokenize(text: string): string[] {
  const normalized = text.replace(/\[\s*_+\s*\]/g, CENSORED_WORD);
  return normalized.match(/\[[^\]]*\]\S*|\([^)]*\)\S*|\S+/g) ?? [];
}
