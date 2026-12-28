"use client";

import { useEffect, useState } from "react";
import { fixesFor } from "@/lib/transcription/fixes";
import type { ClipWords, Doubt, ReviewedWord, WordFix } from "@/types";
import { cn } from "@/utils/cn";
import { formatTimecode } from "@/utils/format";
import { api } from "./api";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const REASON: Record<Doubt["why"], string> = {
  "heard differently": "This came out differently when it was listened to again.",
  unsure: "The speech recognition wasn’t sure of this.",
  "two at once": "Two people speak at once here.",
};

const LINK =
  "text-[13px] text-foreground underline decoration-foreground/30 decoration-1 underline-offset-4 hover:decoration-foreground";

/** A word, or a stretch without any, that is open for editing. */
type Selected = { word: number } | { gap: number } | null;

/**
 * The words of a clip's captions, each of which can be corrected. Changes nothing by
 * itself: the corrections go to `onChange`, and take effect with the next render.
 */
export function WordsEditor({
  clipId,
  fixes,
  onChange,
  onListen,
}: {
  clipId: string;
  fixes: WordFix[];
  onChange: (fixes: WordFix[]) => void;
  /** Play the reel between two moments, in seconds from its start. */
  onListen?: (from: number, to: number) => void;
}) {
  const [review, setReview] = useState<ClipWords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selected>(null);

  useEffect(() => {
    let gone = false;
    api
      .getClipWords(clipId)
      .then((r) => !gone && setReview(r))
      .catch((e) => !gone && setError(e instanceof Error ? e.message : "The words could not be loaded."));
    return () => {
      gone = true;
    };
  }, [clipId]);

  if (error) return <p className="text-[13px] text-destructive">{error}</p>;
  if (!review) {
    return <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">listening to the words…</p>;
  }
  if (review.words.length === 0 && review.gaps.length === 0) {
    return <p className="text-[13px] text-muted-foreground">This reel shows no words of its own.</p>;
  }

  const { clip, words, gaps, fast } = review;
  const byWord = fixesFor(words.map((w) => ({ text: w.heard, start: w.start })), fixes);
  const fixOf = (w: ReviewedWord) => byWord[words.indexOf(w)];
  const gapFix = (g: ClipWords["gaps"][number]) =>
    fixes.find((f) => f.heard === "" && f.start < g.end && (f.end ?? f.start) > g.start);
  const open = words.filter((w) => w.doubt && !fixOf(w)).length;

  /** Say what some words are, whatever was said about them before. */
  const say = (which: ReviewedWord[], texts: (string | null)[]) => {
    const old = which.map(fixOf);
    onChange([
      ...fixes.filter((f) => !old.includes(f)),
      ...which.flatMap((w, i) => (texts[i] === null ? [] : [{ start: w.start, heard: w.heard, text: texts[i]! }])),
    ]);
  };
  const fillGap = (g: ClipWords["gaps"][number], text: string) => {
    const old = gapFix(g);
    onChange([...fixes.filter((f) => f !== old), ...(text ? [{ start: g.start, end: g.end, heard: "", text }] : [])]);
  };
  const time = (sec: number) => formatTimecode(Math.max(0, sec - clip.start));
  const listen = (from: number, to: number) => onListen?.(Math.max(0, from - clip.start - 0.4), to - clip.start + 0.4);

  /** Words and gaps in the order they come. */
  const items = [
    ...words.map((w, i) => ({ at: w.start, word: i, gap: -1 })),
    ...gaps.map((g, i) => ({ at: g.start, word: -1, gap: i })),
  ].sort((a, b) => a.at - b.at);

  return (
    <div data-testid="words-editor">
      <Label>
        What is said{open > 0 && <span className="text-primary"> · {open} to check</span>}
      </Label>
      <p className="mt-1.5 text-sm leading-7">
        {items.map(({ word, gap }) => {
          if (gap >= 0) {
            const g = gaps[gap]!;
            const text = gapFix(g)?.text;
            const isOpen = selected !== null && "gap" in selected && selected.gap === gap;
            return (
              <button
                key={`g${gap}`}
                type="button"
                data-testid="word-gap"
                onClick={() => setSelected(isOpen ? null : { gap })}
                className={cn(
                  "mr-1 rounded-sm border-b border-dashed px-0.5",
                  text ? "border-foreground/50" : "border-primary font-mono text-[11px] text-muted-foreground",
                  isOpen && "bg-foreground text-background",
                )}
              >
                {text || (g.instead ? `${g.instead}?` : `voice ${time(g.start)}-${time(Math.ceil(g.end - clip.start) + clip.start)}`)}
              </button>
            );
          }
          const w = words[word]!;
          const fix = fixOf(w);
          const isOpen = selected !== null && "word" in selected && selected.word === word;
          return (
            <button
              key={`w${word}`}
              type="button"
              data-testid="word"
              data-doubt={w.doubt && !fix ? w.doubt.why : undefined}
              onClick={() => setSelected(isOpen ? null : { word })}
              className={cn(
                "mr-0.5 rounded-sm border-b border-transparent px-0.5 hover:border-foreground/40",
                w.doubt && !fix && "border-dashed border-primary",
                fix && fix.text !== w.heard && "border-foreground/50 font-medium",
                fix && !fix.text && "text-muted-foreground line-through",
                isOpen && "bg-foreground text-background",
              )}
            >
              {fix?.text || w.heard}
            </button>
          );
        })}
      </p>

      {selected && "word" in selected && (
        <WordForm
          key={selected.word}
          word={words[selected.word]!}
          text={fixOf(words[selected.word]!)?.text ?? null}
          at={time(words[selected.word]!.start)}
          onText={(text) => say([words[selected.word]!], [text])}
          onUseOther={() => {
            const { group, instead = "" } = words[selected.word]!.doubt!;
            const together = words.filter((w) => w.doubt?.group === group);
            say(together, shareOut(instead.split(" ").filter(Boolean), together.length));
          }}
          onListen={onListen && (() => listen(words[selected.word]!.start, words[selected.word]!.end))}
        />
      )}
      {selected && "gap" in selected && (
        <div data-testid="word-form" className="mt-2 border-l-2 border-foreground/20 pl-3">
          <p className="text-[13px] leading-snug text-muted-foreground">
            {gaps[selected.gap]!.instead
              ? "This was only heard when listening again. If it is said, type it in."
              : "There is a voice here, but no words could be made out. If you can, type them in."}
          </p>
          <Input
            aria-label="Words said here"
            value={gapFix(gaps[selected.gap]!)?.text ?? ""}
            placeholder={gaps[selected.gap]!.instead}
            maxLength={200}
            onChange={(e) => fillGap(gaps[selected.gap]!, e.target.value)}
            className="mt-1.5 h-9 text-sm"
          />
          {onListen && (
            <button
              type="button"
              onClick={() => listen(gaps[selected.gap]!.start, gaps[selected.gap]!.end)}
              className={cn(LINK, "mt-2")}
            >
              Listen
            </button>
          )}
        </div>
      )}

      {fast.length > 0 && (
        <p data-testid="words-fast" className="mt-2 text-[13px] leading-snug text-muted-foreground">
          Very fast at {fast.map((f) => `${time(f.start)}-${time(f.end)}`).join(", ")}: mistakes are most likely there.
        </p>
      )}
      <p className="mt-2 text-[13px] leading-snug text-muted-foreground">
        Dashed words may be wrong. The others can be, too.
      </p>
    </div>
  );
}

function WordForm({
  word,
  text,
  at,
  onText,
  onUseOther,
  onListen,
}: {
  word: ReviewedWord;
  /** What it was corrected to, or null. */
  text: string | null;
  at: string;
  onText: (text: string | null) => void;
  onUseOther: () => void;
  onListen?: () => void;
}) {
  const { doubt, heard } = word;
  return (
    <div data-testid="word-form" className="mt-2 border-l-2 border-foreground/20 pl-3">
      {doubt && (
        <p className="text-[13px] leading-snug text-muted-foreground">
          {REASON[doubt.why]}
          {doubt.group !== undefined && (doubt.instead ? ` The other time: “${doubt.instead.replace(/[.,]$/, "")}”.` : " The other time there was nothing.")}
        </p>
      )}
      <Input
        aria-label={`Word at ${at}`}
        value={text ?? heard}
        maxLength={200}
        onChange={(e) => onText(e.target.value)}
        className="mt-1.5 h-9 text-sm"
      />
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        {onListen && (
          <button type="button" onClick={onListen} className={LINK}>
            Listen
          </button>
        )}
        {doubt?.instead && (
          <button type="button" onClick={onUseOther} className={LINK}>
            Use that
          </button>
        )}
        {doubt && text === null && (
          <button type="button" onClick={() => onText(heard)} className={LINK}>
            It’s right
          </button>
        )}
        {text !== null && (
          <button type="button" onClick={() => onText(null)} className={LINK}>
            Undo
          </button>
        )}
      </div>
    </div>
  );
}

/** Give each of `places` words its part of a phrase, which may have more words or fewer. */
export function shareOut(phrase: string[], places: number): string[] {
  return Array.from({ length: places }, (_, i) => {
    const [from, to] = [i, i + 1].map((k) => Math.round((k * phrase.length) / places));
    return phrase.slice(from, to).join(" ");
  });
}
