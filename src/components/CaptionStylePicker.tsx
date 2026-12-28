"use client";

import {
  CAPTION_COLORS,
  CAPTION_EXISTING,
  CAPTION_MODES,
  CAPTION_POSITIONS,
  CAPTION_SIZES,
  CAPTION_STYLES,
  type CaptionLook,
  type CaptionStyle,
} from "@/types";
import { defaultLook, HIGHLIGHT_COLORS, normalizeLook } from "@/lib/video/caption-look";
import { cn } from "@/utils/cn";

/** A segmented control: one connected group, one active segment. */
function Segmented<T extends string>({
  label,
  options,
  labels,
  value,
  onChange,
  swatch,
  compact,
}: {
  label: string;
  options: readonly T[];
  labels: Record<T, string>;
  value: T;
  onChange: (v: T) => void;
  /** Show this colour instead of the option's name. */
  swatch?: (v: T) => string | null;
  /** For narrow places. */
  compact?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex max-w-full divide-x divide-border overflow-hidden rounded-sm border border-border"
    >
      {options.map((o) => {
        const color = swatch?.(o);
        const active = value === o;
        return (
          <button
            key={o}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={color ? labels[o] : undefined}
            title={color ? labels[o] : undefined}
            onClick={() => onChange(o)}
            className={cn(
              "flex h-8 items-center transition-colors",
              compact ? "px-[7px] text-xs" : "px-2.5 text-[13px]",
              active
                ? "bg-foreground text-background"
                : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
            )}
          >
            {color ? (
              <span className="h-3.5 w-3.5 rounded-[1px]" style={{ backgroundColor: color }} />
            ) : (
              labels[o]
            )}
          </button>
        );
      })}
    </div>
  );
}

const STYLE_LABELS: Record<CaptionStyle, string> = {
  classic: "Classic",
  bold: "Bold",
  minimal: "Minimal",
  highlight: "Highlight",
  none: "Off",
};

export function CaptionStylePicker({
  value,
  onChange,
  compact,
}: {
  value: CaptionStyle;
  onChange: (s: CaptionStyle) => void;
  compact?: boolean;
}) {
  return (
    <Segmented
      label="Caption style"
      options={CAPTION_STYLES}
      labels={STYLE_LABELS}
      compact={compact}
      value={value}
      onChange={onChange}
    />
  );
}

/** Everything about a caption style that can be adjusted. */
export function CaptionLookPicker({
  style,
  value,
  onChange,
  compact,
}: {
  style: CaptionStyle;
  value: CaptionLook;
  onChange: (look: CaptionLook) => void;
  compact?: boolean;
}) {
  if (style === "none") return null;
  const look = { ...defaultLook(style), ...value };
  const set = (change: CaptionLook) => onChange(normalizeLook(style, { ...value, ...change }));
  const row = (name: string, control: React.ReactNode) => (
    <div className={cn("flex gap-x-4 gap-y-1.5", compact ? "flex-col items-start" : "items-center")}>
      <span className="kicker w-20 shrink-0">{name}</span>
      {control}
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      {row(
        "Words",
        <Segmented
          label="Words"
          compact={compact}
          options={CAPTION_MODES}
          labels={{ word: "Highlighted", phrase: "Plain phrase" }}
          value={look.mode}
          onChange={(mode) => set({ mode })}
        />,
      )}
      {look.mode === "word" &&
        row(
          "Colour",
          <Segmented
            label="Highlight colour"
            compact={compact}
            options={CAPTION_COLORS}
            labels={{ auto: "Auto", red: "Red", yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink" }}
            value={look.color}
            onChange={(color) => set({ color })}
            swatch={(c) => (c === "auto" ? null : HIGHLIGHT_COLORS[c].onDark)}
          />,
        )}
      {row(
        "Size",
        <Segmented
          label="Caption size"
          compact={compact}
          options={CAPTION_SIZES}
          labels={{ small: "Small", medium: "Medium", large: "Large" }}
          value={look.size}
          onChange={(size) => set({ size })}
        />,
      )}
      {row(
        "Position",
        <Segmented
          label="Caption position"
          compact={compact}
          options={CAPTION_POSITIONS}
          labels={{ top: "Top", middle: "Middle", bottom: "Bottom" }}
          value={look.position}
          onChange={(position) => set({ position })}
        />,
      )}
      {row(
        "Existing",
        <Segmented
          label="Captions the video already has"
          compact={compact}
          options={CAPTION_EXISTING}
          labels={{ auto: "Auto", keep: "Keep", replace: "Replace" }}
          value={look.existing}
          onChange={(existing) => set({ existing })}
        />,
      )}
    </div>
  );
}
