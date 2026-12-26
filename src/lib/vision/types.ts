import type { z } from "zod/v4";

export interface VisionRequest<T> {
  system: string;
  prompt: string;
  /** Local image files, in the order the prompt refers to them. */
  images: string[];
  /**
   * The shape of the answer. Replies that don't match are an error. No number
   * ranges or list lengths: Claude's API refuses schemas that have them.
   */
  schema: z.ZodType<T>;
  maxTokens?: number;
  /** Let a local model reason before it answers: slower, fewer misreadings. */
  think?: boolean;
}

/**
 * A model that can look at images and answer in a fixed shape. Local (Ollama) and
 * hosted (Claude) models sit behind the same interface, so the highlight pipeline
 * doesn't know or care where the looking happens.
 */
export interface VisionModel {
  readonly name: string;
  /** Throw a message the user can act on if the model can't be used right now. */
  ready(): Promise<void>;
  ask<T>(request: VisionRequest<T>): Promise<T>;
}

/** The model answered, but not with something usable. Asking again may help. */
export class UnusableAnswer extends Error {}

/** Parse a JSON reply and check it against the schema. */
export function parseAnswer<T>(text: string, schema: z.ZodType<T>): T {
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  let value: unknown;
  try {
    value = JSON.parse(first >= 0 ? text.slice(first, last + 1) : text);
  } catch {
    throw new UnusableAnswer(`not JSON: ${text.slice(0, 200)}`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UnusableAnswer(parsed.error.message.slice(0, 400));
  return parsed.data;
}
