import { promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import { z } from "zod/v4";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { parseAnswer, UnusableAnswer, type VisionModel, type VisionRequest } from "./types";

// One size for every request: Ollama reloads the model whenever this changes.
const CONTEXT_TOKENS = 16_384;
const THINKING_TOKENS = 4_000;
// About 15 seconds is normal. When another program fills the GPU's memory it is
// minutes, and waiting is better than losing the whole analysis.
const REQUEST_TIMEOUT_MS = 15 * 60_000;

/** A vision model running on this machine through Ollama. Free, and no footage leaves it. */
export class OllamaVisionModel implements VisionModel {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
  ) {
    this.name = `ollama/${model}`;
  }

  async ready(): Promise<void> {
    let models: { name: string }[];
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5_000) });
      models = ((await res.json()) as { models: { name: string }[] }).models;
    } catch (e) {
      throw errors.ai(
        "The local vision model isn't running, and GTA 6 clips can't be judged without it. Start it with `npm run vision`, then try again.",
        e,
      );
    }
    const wanted = this.model.includes(":") ? this.model : `${this.model}:latest`;
    if (!models.some((m) => m.name === wanted)) {
      throw errors.ai(`The vision model "${this.model}" isn't installed. Run \`npm run setup:vision\`.`);
    }
  }

  async ask<T>(request: VisionRequest<T>): Promise<T> {
    const images = await Promise.all(request.images.map((f) => fs.readFile(f, "base64")));
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const text = await this.chat(request, images, attempt);
      try {
        return parseAnswer(text, request.schema);
      } catch (e) {
        if (!(e instanceof UnusableAnswer)) throw e;
        lastError = e;
        logger.warn("vision model gave an unusable answer", { attempt, cause: e.message });
      }
    }
    throw lastError;
  }

  private async chat<T>(request: VisionRequest<T>, images: string[], attempt: number): Promise<string> {
    let res: { status: number; text: string };
    try {
      res = await post(`${this.baseUrl}/api/chat`, {
        model: this.model,
        stream: false,
        think: request.think ?? false,
        keep_alive: "3m",
        format: z.toJSONSchema(request.schema),
        // Repeatable: the same video gives the same clips. A retry must differ.
        options: {
          temperature: attempt === 0 ? 0 : 0.4,
          seed: 7 + attempt,
          num_ctx: CONTEXT_TOKENS,
          num_predict: (request.maxTokens ?? 2_000) + (request.think ? THINKING_TOKENS : 0),
        },
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.prompt, images },
        ],
      });
    } catch (e) {
      throw errors.ai("The local vision model stopped responding. Check `npm run vision` and try again.", e);
    }
    let body: { message?: { content?: string }; error?: string } = {};
    try {
      body = JSON.parse(res.text);
    } catch {
      // Handled below: no content is an unusable answer.
    }
    if (res.status !== 200) throw errors.ai("The local vision model failed. Check the `npm run vision` window.", body.error);
    return body.message?.content ?? "";
  }
}

/**
 * POST JSON and wait as long as REQUEST_TIMEOUT_MS. Not `fetch`: that always
 * gives up after five minutes without headers, and Ollama sends none until the
 * answer is complete.
 */
function post(url: string, body: object): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).request(
      url,
      { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
