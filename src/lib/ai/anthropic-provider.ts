import Anthropic from "@anthropic-ai/sdk";
import { errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import type { ClipSuggestion, Transcript } from "@/types";
import type { ClipSelectionOptions, ClipSelectionProvider } from "./types";
import {
  buildSentences,
  dedupeClips,
  refineBoundaries,
  textBetween,
  type Sentence,
} from "./narrative";

/**
 * Room for the reply. Only tokens actually produced are billed; a tight limit
 * saves nothing and cuts the JSON off mid-way, which loses the whole answer.
 */
const MAX_REPLY_TOKENS = 16_000;

/**
 * The model rates how well each moment stands alone. Below this it is telling us
 * a viewer won't follow the clip, so no amount of excitement should rank it.
 */
const MIN_STANDALONE = 40;

/**
 * A semantic "moment" the model found in the transcript. It deliberately
 * separates the *peak* (the most interesting instant) from the *resolution*
 * (where the idea concludes) — these are usually different timestamps — and the
 * natural *idea start*. The deterministic narrative engine then snaps these
 * rough spans to real sentence/pause boundaries.
 */
interface RawMoment {
  kind?: string;
  ideaStart?: number;
  peakStart?: number;
  peakEnd?: number;
  resolutionEnd?: number;
  title?: string;
  hook?: string;
  hookScore?: number;
  contentScore?: number;
  peakScore?: number;
  standalone?: number;
  viralPotential?: number;
  reason?: string;
}

/**
 * Claude-powered clip selection. The model reads a timestamped transcript and
 * returns semantic moments with a hook → build-up → peak → resolution shape;
 * the deterministic engine then refines the exact in/out points and blends the
 * model's engagement judgment with a measured ending-quality score.
 */
export class AnthropicClipSelectionProvider implements ClipSelectionProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model: string) {
    if (!apiKey) throw errors.ai("AI_API_KEY is not configured.");
    this.client = new Anthropic({ apiKey });
  }

  async findClips(
    transcript: Transcript,
    durationSec: number,
    options: ClipSelectionOptions,
  ): Promise<ClipSuggestion[]> {
    const sentences = buildSentences(transcript);
    if (sentences.length === 0) return []; // nothing was said; nothing to ask about

    const system = [
      "You are an expert short-form video editor who cuts Shorts/Reels/TikToks",
      "from long videos. A great clip is not just an interesting sentence — it is",
      "a complete little story: HOOK -> CONTEXT -> BUILD-UP -> PEAK -> RESOLUTION.",
      "",
      "Your job is to find self-contained moments that make sense WITHOUT the rest",
      "of the video: strong hooks, surprising statements, compelling stories,",
      "punchlines, strong opinions, emotional beats, and useful takeaways.",
      "",
      "CRITICAL: for each moment, distinguish THREE different timestamps:",
      "- ideaStart: where the idea/story naturally BEGINS (so the viewer has",
      "  enough context — not mid-sentence, not referencing something unseen).",
      "- peakStart/peakEnd: the single most interesting/exciting instant.",
      "- resolutionEnd: where the idea CONCLUDES and the viewer feels satisfied",
      "  (a punchline, realization, answer, or takeaway). This is usually LATER",
      "  than the peak. Prefer a slightly longer clip that resolves over a short",
      "  one that stops right after the exciting line. But do NOT include trailing",
      "  content once the speaker moves to an unrelated topic.",
      "",
      `Target ${options.minSeconds}-${options.maxSeconds}s per clip. Avoid clips`,
      "that need minutes of prior context, and avoid repeating the same point.",
      "",
      "Return ONLY valid JSON, no prose, matching exactly:",
      '{"moments":[{"kind":string,"ideaStart":number,"peakStart":number,',
      '"peakEnd":number,"resolutionEnd":number,"title":string,"hook":string,',
      '"hookScore":number,"contentScore":number,"peakScore":number,',
      '"standalone":number,"viralPotential":number,"reason":string}]}',
      "All timestamps are seconds into the video. All *Score fields, standalone",
      "and viralPotential are 0-100. standalone is how well a viewer who has never",
      "seen the video would follow the clip.",
      'kind is one of: "story","insight","question_answer","argument","anecdote",',
      '"joke","hot_take","how_to","emotional". title is a punchy headline.',
      `Return at most ${options.maxSuggestions} moments, best first.`,
    ].join("\n");

    const user = [
      `Video duration: ${durationSec.toFixed(1)}s.`,
      "Timestamped transcript (each line: [start-end] text):",
      this.formatTranscript(sentences),
    ].join("\n");

    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create({
        model: this.model,
        max_tokens: MAX_REPLY_TOKENS,
        system,
        messages: [{ role: "user", content: user }],
      });
    } catch (e) {
      throw this.requestError(e);
    }

    const stop: string | null = res.stop_reason;
    if (stop === "refusal") throw errors.ai("The AI declined to analyze this video.");
    if (stop === "max_tokens") {
      throw errors.ai("The AI's answer was cut off. Try lowering MAX_CLIP_SUGGESTIONS.");
    }
    logger.info("AI clip detection", {
      model: this.model,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
    });

    const text = res.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim();
    return this.refineAndScore(this.parseJson(text), sentences, durationSec, options);
  }

  /** Say what the user can do about it, when there is something. */
  private requestError(e: unknown) {
    const status = e instanceof Anthropic.APIError ? e.status : undefined;
    if (status === 401 || status === 403) {
      return errors.ai("The AI service rejected the API key. Check AI_API_KEY in .env.", e);
    }
    if (status === 404) {
      return errors.ai(`The AI model "${this.model}" was not found. Check AI_MODEL in .env.`, e);
    }
    if (status === 429 || status === 529) {
      return errors.ai("The AI service is busy or rate-limited. Please try again shortly.", e);
    }
    return errors.ai("The AI clip detection request failed.", e);
  }

  /**
   * One line per sentence, so the times the model picks from are places a clip
   * can actually start or end. The whole transcript is sent: an hour of speech is
   * about 20k tokens, and cutting it off hides the rest of the video.
   */
  private formatTranscript(sentences: Sentence[]): string {
    return sentences
      .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`)
      .join("\n");
  }

  private parseJson(text: string): RawMoment[] {
    let body = text.trim();
    body = body.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
    const first = body.indexOf("{");
    const last = body.lastIndexOf("}");
    if (first >= 0 && last > first) body = body.slice(first, last + 1);

    try {
      const parsed = JSON.parse(body) as { moments?: RawMoment[]; clips?: RawMoment[] };
      const list = parsed.moments ?? parsed.clips; // tolerate the older key
      return Array.isArray(list) ? list : [];
    } catch (e) {
      logger.error("failed to parse AI moment JSON", { sample: text.slice(0, 300) });
      throw errors.ai("The AI returned an unreadable response.", e);
    }
  }

  /**
   * Snap each model moment to real sentence boundaries and compute a composite
   * score that blends the model's engagement judgment with the measured
   * ending-quality from the deterministic engine.
   */
  private refineAndScore(
    moments: RawMoment[],
    sentences: Sentence[],
    durationSec: number,
    options: ClipSelectionOptions,
  ): ClipSuggestion[] {
    interface Cand {
      start: number;
      end: number;
      score: number;
      text: string;
      title: string;
      hook: string;
      reason: string;
      preview: string;
    }
    const candidates: Cand[] = [];

    for (const m of moments) {
      const peakStart = num(m.peakStart ?? m.ideaStart);
      if (peakStart === null || peakStart < 0 || peakStart > durationSec) {
        // Not a moment in this video; snapping it to the nearest sentence would
        // produce an unrelated clip under this title.
        logger.warn("ignored an AI moment outside the video", { peakStart, title: m.title });
        continue;
      }
      if (m.standalone !== undefined && clamp100(m.standalone) < MIN_STANDALONE) {
        logger.info("skipped an AI moment that needs prior context", { title: m.title });
        continue;
      }
      const peakEnd = Math.max(peakStart, num(m.peakEnd) ?? peakStart);
      const resolution = num(m.resolutionEnd);

      const refined = refineBoundaries({
        sentences,
        roughStart: Math.min(peakStart, num(m.ideaStart) ?? peakStart),
        // An idea can't resolve before its peak; treat that as "not given".
        resolutionEnd: resolution !== null && resolution >= peakStart ? resolution : undefined,
        peakStart,
        peakEnd,
        minSeconds: options.minSeconds,
        maxSeconds: options.maxSeconds,
        durationSec,
      });
      if (!refined) continue;
      const { start, end, endingQuality } = refined;
      const text = textBetween(sentences, start, end);

      // Composite 0-100: the model's content/hook/viral judgment plus the
      // measured ending quality (so a satisfying resolution is rewarded).
      const engagement =
        0.3 * clamp100(m.peakScore) +
        0.2 * clamp100(m.hookScore) +
        0.2 * clamp100(m.viralPotential) +
        0.15 * clamp100(m.contentScore) +
        0.15 * clamp100(m.standalone);
      const endingBonus = Math.min(15, Math.max(-10, endingQuality * 0.25));
      const score = Math.max(1, Math.min(100, Math.round(engagement + endingBonus)));

      const title = (m.title ?? "Highlight").toString().slice(0, 120);
      const hook = (m.hook ?? m.title ?? "").toString().slice(0, 200);
      const base = (m.reason ?? "Selected by AI.").toString().slice(0, 240);
      const endNote =
        endingQuality >= 30
          ? " Ends on a clear conclusion."
          : endingQuality >= 10
            ? " Trimmed to a natural stopping point."
            : "";
      candidates.push({
        start,
        end,
        score,
        text: text || hook,
        title,
        hook,
        reason: `${base}${endNote}`.slice(0, 300),
        preview: (text || hook).slice(0, 220),
      });
    }

    const chosen = dedupeClips(candidates, options.maxSuggestions);
    return chosen.map((c) => ({
      start: +c.start.toFixed(2),
      end: +c.end.toFixed(2),
      title: c.title,
      hook: c.hook,
      score: c.score,
      reason: c.reason,
      transcriptPreview: c.preview,
    }));
  }
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp100(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 50; // neutral default when the model omits a field
  return Math.max(0, Math.min(100, n));
}
