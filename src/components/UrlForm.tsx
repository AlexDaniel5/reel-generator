"use client";

import { useState } from "react";
import { CLIP_CATEGORIES, type ClipCategory } from "@/types";
import { cn } from "@/utils/cn";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const CATEGORY_LABELS: Record<ClipCategory, string> = {
  talking: "Talking",
  smash_ultimate: "Smash Ultimate",
  gta6: "GTA 6",
};

/** A segmented control for the analysis category — one connected group. */
function CategoryPicker({
  value,
  onChange,
  disabled,
}: {
  value: ClipCategory;
  onChange: (c: ClipCategory) => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Video category"
      className="inline-flex divide-x divide-border overflow-hidden rounded-sm border border-border"
    >
      {CLIP_CATEGORIES.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          disabled={disabled}
          onClick={() => onChange(c)}
          className={cn(
            "h-8 px-2.5 text-[13px] transition-colors disabled:opacity-50",
            value === c
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
          )}
        >
          {CATEGORY_LABELS[c]}
        </button>
      ))}
    </div>
  );
}

export function UrlForm({
  onSubmit,
  disabled,
}: {
  onSubmit: (url: string, category: ClipCategory) => void;
  disabled?: boolean;
}) {
  const [url, setUrl] = useState("");
  // Smash is the current focus, so it's the default selection.
  const [category, setCategory] = useState<ClipCategory>("smash_ultimate");

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (url.trim()) onSubmit(url.trim(), category);
      }}
    >
      <div className="flex flex-col gap-3 sm:flex-row">
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://youtube.com/watch?v=..."
          aria-label="YouTube URL"
          disabled={disabled}
          className="flex-1"
        />
        <Button type="submit" size="lg" disabled={disabled || !url.trim()}>
          {disabled ? "Analyzing…" : "Analyze Video"}
        </Button>
      </div>
      <div className="flex items-center gap-3">
        <span className="kicker">Category</span>
        <CategoryPicker value={category} onChange={setCategory} disabled={disabled} />
      </div>
    </form>
  );
}
