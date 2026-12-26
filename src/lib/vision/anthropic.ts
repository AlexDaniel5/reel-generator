import { promises as fs } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod/v4";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { parseAnswer, UnusableAnswer, type VisionModel, type VisionRequest } from "./types";

/** Claude as the vision model. Costs money per video, and sends frames to Anthropic. */
export class AnthropicVisionModel implements VisionModel {
  readonly name: string;
  private readonly client: Anthropic;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
  ) {
    this.name = `anthropic/${model}`;
    this.client = new Anthropic({ apiKey: apiKey || "missing" });
  }

  async ready(): Promise<void> {
    if (!this.apiKey) {
      throw errors.ai("VISION_PROVIDER is \"anthropic\" but AI_API_KEY is not set in .env.");
    }
  }

  async ask<T>(request: VisionRequest<T>): Promise<T> {
    const images = await Promise.all(
      request.images.map(async (file) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: "image/jpeg" as const, data: await fs.readFile(file, "base64") },
      })),
    );
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create({
        model: this.model,
        // Thinking counts towards this limit, so it is far above the answer's size.
        max_tokens: 16_000,
        system: request.system,
        messages: [{ role: "user", content: [...images, { type: "text", text: request.prompt }] }],
        // Newer than this SDK's types; the API enforces the answer's shape.
        ...({
          output_config: {
            effort: "medium",
            format: { type: "json_schema", schema: z.toJSONSchema(request.schema) },
          },
        } as object),
      });
    } catch (e) {
      const status = e instanceof Anthropic.APIError ? e.status : undefined;
      if (status === 401 || status === 403) throw errors.ai("The AI service rejected the API key. Check AI_API_KEY in .env.", e);
      if (status === 404) throw errors.ai(`The vision model "${this.model}" was not found. Check VISION_MODEL in .env.`, e);
      throw errors.ai("The AI vision request failed. Please try again shortly.", e);
    }
    logger.info("vision request", { model: this.model, usage: res.usage });
    const stop: string | null = res.stop_reason;
    if (stop !== "end_turn") throw new UnusableAnswer(`stopped: ${stop}`);
    return parseAnswer(res.content.map((b) => (b.type === "text" ? b.text : "")).join(""), request.schema);
  }
}
