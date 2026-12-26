import { config } from "@/lib/config";
import { createLimiter } from "./limiter";

/**
 * The one queue for rendering clips in this process, whichever feature asks.
 * Each render uses every core, so the limit only helps if nothing goes around it.
 *
 * Kept on globalThis because Next.js can load this module more than once.
 */
const holder = globalThis as unknown as { __reelRenderQueue?: ReturnType<typeof createLimiter> };

export const limitRenders = (holder.__reelRenderQueue ??= createLimiter(config.jobs.maxRenders));
