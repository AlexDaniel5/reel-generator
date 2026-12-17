import type { ChatMessage, ChatSecond } from "./types";

/**
 * Chat reaction lexicon, matched per token.
 *
 * Kick emote names carry a collection/channel prefix in lowercase
 * ("collectiblesGoldenKEKW", "deenthegreatL", "bangwilliamsOHNOOO"), so emote
 * names are reduced to their core ("KEKW", "L", "OHNOOO") first. Tokens are
 * lowercased with letter runs collapsed ("LMAOOOO" → "lmao", "nahhh" → "nah"),
 * so stretched spellings match their base word. Many viewers type 7TV/BTTV
 * emote names as plain words; those are tokens too.
 */
export function collapse(tok: string): string {
  return tok.toLowerCase().replace(/(.)\1+/g, "$1");
}

/** "collectiblesGoldenKEKW" → "KEKW"; "deenthegreatW" → "W"; "KEKW" → "KEKW". */
export function emoteCore(name: string): string {
  let n = name.replace(/^[a-z0-9]+(?=[A-Z])/, "");
  n = n.replace(/^(Golden|wide|Wide|Big|Mini|Giga|Super)(?=[A-Z])/, "");
  return n || name;
}

const set = (...words: string[]) => new Set(words.map(collapse));

const LAUGH = set(
  "kekw", "kek", "kekl", "lo", "lul", "lule", "omegalol", "kekleo", "keklmao", "kekwait", "omegalul", "lul", "lulw", "lulwut", "icant", "lmao", "lmfao",
  "lol", "lolol", "haha", "hahaha", "hehe", "xd", "rofl", "pepelaugh", "dogekek", "kappa", "dead", "imdead", "crying",
  "cackle", "laughing", "lmaoo", "ded", "xqcLaugh", "xqcLL", "forsenlaughingatyou", "lulwhat",
);
const HYPE = set(
  "pog", "pogu", "poggers", "pogchamp", "letsgo", "w", "ww", "www", "gg", "ggs", "ez", "clap", "hype", "sheesh", "goat",
  "goated", "insane", "cinema", "banger", "peak", "huge", "fire", "clutch", "massive", "hypers", "pagman", "pagchomp",
  "epic", "wow", "ewww",
);
const SHOCK = set(
  "what", "wut", "wtf", "monkas", "monkaw", "monkamega", "monkahmm", "noway", "omg", "holy", "wait", "aware", "wideeyes",
  "huh", "kkhuh", "ohno", "ohnoo", "jesus", "outtapocket", "bruh", "nani", "shocked", "scared", "yikes", "ayo",
  "dafuq", "wth", "nahh", "hellno", "omfg", "whatt", "pausechamp", "susge",
);
const CRINGE = set(
  "weirdchamp", "weird", "cringe", "corny", "l", "ll", "lll", "trash", "wack", "mid", "sus", "sussy", "zesty", "captfail",
  "fail", "ratio", "halt", "arnoldhalt", "boo", "ew", "eww", "gross", "nope", "dansgame", "residentsleeper",
  "yawn", "flop", "fraud", "clown", "pepega", "biblethump",
);
const SAD = set("sadge", "rip", "pepehands", "o7", "f", "pain", "copium", "sadcat", "peepohands", "unlucky");

// Phrases and emoji that tokenisation would break apart.
const LAUGH_RE = /(😂|🤣|💀|😭|\bha(ha)+|\blo+l+\b|\blm(f)?a+o+|\bkek\w*)/i;
const HYPE_RE = /(🔥|let'?s go+|\bw+ (stream|chat|clip)|🐐)/i;
const SHOCK_RE = /(\?{2,}|‼|😳|😱|😨|\boh no+\b|\bbro what|\bhell (nah|no)|\bno way\b|\bwhat the\b|!{3,})/i;
const CRINGE_RE = /(🤡|🌽|🍅|🤮|🙄|\bnah+ this\b|\bthis ain'?t it|\bnot it\b|\bso corny|\bcringe)/i;
const SAD_RE = /(😢|💔|🥲)/;

const ALL_REACTION = new Set([...LAUGH, ...HYPE, ...SHOCK, ...CRINGE, ...SAD]);

const REACTION_SUFFIXES = [...ALL_REACTION].filter((r) => r.length >= 3);
const EMOTE_PREFIX = /^(collectibles|emoji|xqc|kick)/i;

/**
 * True for tokens that are reactions/emotes rather than descriptive words.
 * Handles all-lowercase prefixed emote names too ("collectiblesgoldenkekw").
 */
export function isReactionToken(tok: string): boolean {
  const c = collapse(emoteCore(tok));
  if (ALL_REACTION.has(c)) return true;
  if (EMOTE_PREFIX.test(tok)) return true;
  return c.length > 5 && REACTION_SUFFIXES.some((r) => c.endsWith(r));
}

export interface MessageTags {
  laugh: boolean;
  hype: boolean;
  shock: boolean;
  cringe: boolean;
  sad: boolean;
  caps: boolean;
  norm: string;
}

/** Normalise for "chat in unison" grouping: KEKW KEKW KEKW → "kekw". */
export function normalizeForUnison(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}?! ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  const dedup: string[] = [];
  for (const w of words) if (dedup[dedup.length - 1] !== w) dedup.push(w);
  // A repeated copypasta collapses to its first few distinct words.
  return [...new Set(dedup)].slice(0, 6).join(" ").slice(0, 60);
}

export function tagMessage(m: Pick<ChatMessage, "content" | "emotes">): MessageTags {
  const tokens = new Set<string>();
  for (const e of m.emotes) {
    tokens.add(collapse(emoteCore(e)));
    tokens.add(collapse(e));
  }
  for (const w of m.content.split(/[^\p{L}\p{N}']+/u)) {
    if (!w) continue;
    tokens.add(collapse(emoteCore(w)));
    tokens.add(collapse(w.replace(/'/g, "")));
  }
  const has = (lex: Set<string>) => {
    for (const t of tokens) if (lex.has(t)) return true;
    return false;
  };
  const letters = m.content.replace(/[^A-Za-z]/g, "");
  const text = m.content;
  return {
    laugh: has(LAUGH) || LAUGH_RE.test(text),
    hype: has(HYPE) || HYPE_RE.test(text),
    shock: has(SHOCK) || SHOCK_RE.test(text),
    cringe: has(CRINGE) || CRINGE_RE.test(text),
    sad: has(SAD) || SAD_RE.test(text),
    caps: letters.length >= 6 && letters === letters.toUpperCase(),
    norm: normalizeForUnison(`${m.content} ${m.emotes.map(emoteCore).join(" ")}`),
  };
}

interface Bucket {
  users: Set<number>;
  msgs: number;
  laugh: Set<number>;
  hype: Set<number>;
  shock: Set<number>;
  cringe: Set<number>;
  sad: Set<number>;
  caps: Set<number>;
  norms: Map<string, Set<number>>;
  samples: string[];
  emotes: Map<string, number>;
}

/**
 * Rolling per-second chat aggregation keyed by receive-time second. Votes are
 * counted per unique user so one spammer can't fake a reaction wave.
 */
export class ChatTimeline {
  private buckets = new Map<number, Bucket>();
  constructor(private readonly keepSec: number) {}

  add(m: ChatMessage): void {
    const s = Math.floor(m.receivedAt / 1000);
    let b = this.buckets.get(s);
    if (!b) {
      b = {
        users: new Set(),
        msgs: 0,
        laugh: new Set(),
        hype: new Set(),
        shock: new Set(),
        cringe: new Set(),
        sad: new Set(),
        caps: new Set(),
        norms: new Map(),
        samples: [],
        emotes: new Map(),
      };
      this.buckets.set(s, b);
      this.prune(s);
    }
    const tags = tagMessage(m);
    const u = m.userId || hashName(m.username);
    b.msgs++;
    b.users.add(u);
    if (tags.laugh) b.laugh.add(u);
    if (tags.hype) b.hype.add(u);
    if (tags.shock) b.shock.add(u);
    if (tags.cringe) b.cringe.add(u);
    if (tags.sad) b.sad.add(u);
    if (tags.caps) b.caps.add(u);
    if (tags.norm) {
      let set = b.norms.get(tags.norm);
      if (!set) b.norms.set(tags.norm, (set = new Set()));
      set.add(u);
    }
    for (const e of new Set(m.emotes)) b.emotes.set(e, (b.emotes.get(e) ?? 0) + 1);
    if (b.samples.length < 40 && m.content.length > 1) b.samples.push(m.content.slice(0, 140));
  }

  private prune(nowSec: number): void {
    for (const k of this.buckets.keys()) if (k < nowSec - this.keepSec) this.buckets.delete(k);
  }

  second(t: number): ChatSecond {
    const b = this.buckets.get(t);
    if (!b) return { t, msgs: 0, users: 0, laugh: 0, hype: 0, shock: 0, cringe: 0, sad: 0, caps: 0, unison: 0, samples: [] };
    let unison = 0;
    for (const set of b.norms.values()) unison = Math.max(unison, set.size);
    return {
      t,
      msgs: b.msgs,
      users: b.users.size,
      laugh: b.laugh.size,
      hype: b.hype.size,
      shock: b.shock.size,
      cringe: b.cringe.size,
      sad: b.sad.size,
      caps: b.caps.size,
      unison,
      samples: b.samples,
    };
  }

  /** Aggregate a receive-time window [from, to] (epoch seconds, inclusive). */
  window(from: number, to: number) {
    const users = new Set<number>();
    const cat = { laugh: new Set<number>(), hype: new Set<number>(), shock: new Set<number>(), cringe: new Set<number>(), sad: new Set<number>(), caps: new Set<number>() };
    const reacting = new Set<number>();
    const norms = new Map<string, Set<number>>();
    const emotes = new Map<string, number>();
    const samples: string[] = [];
    let msgs = 0;
    for (let t = from; t <= to; t++) {
      const b = this.buckets.get(t);
      if (!b) continue;
      msgs += b.msgs;
      for (const u of b.users) users.add(u);
      for (const k of Object.keys(cat) as Array<keyof typeof cat>) for (const u of b[k]) cat[k].add(u);
      for (const k of ["laugh", "hype", "shock", "cringe", "sad"] as const) for (const u of b[k]) reacting.add(u);
      for (const [n, set] of b.norms) {
        let s = norms.get(n);
        if (!s) norms.set(n, (s = new Set()));
        for (const u of set) s.add(u);
      }
      for (const [e, c] of b.emotes) emotes.set(e, (emotes.get(e) ?? 0) + c);
      for (const s of b.samples) if (samples.length < 300) samples.push(s);
    }
    let unison = 0;
    let unisonText = "";
    for (const [n, set] of norms) {
      if (set.size > unison) {
        unison = set.size;
        unisonText = n;
      }
    }
    const topNorms = [...norms.entries()]
      .map(([text, s]) => ({ text, users: s.size }))
      .sort((a, b) => b.users - a.users)
      .slice(0, 8);
    return {
      seconds: to - from + 1,
      msgs,
      users: users.size,
      laugh: cat.laugh.size,
      hype: cat.hype.size,
      shock: cat.shock.size,
      cringe: cat.cringe.size,
      sad: cat.sad.size,
      /** Distinct users who reacted in any category. */
      reacting: reacting.size,
      caps: cat.caps.size,
      unison,
      unisonText,
      topNorms,
      emotes: [...emotes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count })),
      samples,
    };
  }
}

function hashName(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

export type ChatWindow = ReturnType<ChatTimeline["window"]>;
