import { config } from "@/lib/config";
import { AnthropicVisionModel } from "./anthropic";
import { OllamaVisionModel } from "./ollama";
import type { VisionModel } from "./types";

/** Resolve the configured vision model. */
export function getVisionModel(): VisionModel {
  const { provider, model, baseUrl } = config.vision;
  return provider === "anthropic"
    ? new AnthropicVisionModel(config.clips.apiKey, model)
    : new OllamaVisionModel(baseUrl, model);
}

export { UnusableAnswer, type VisionModel, type VisionRequest } from "./types";
