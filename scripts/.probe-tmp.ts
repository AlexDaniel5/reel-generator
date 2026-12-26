import { readFileSync } from "node:fs";
import { buildSentences } from "@/lib/ai/narrative";
import { contactSheets } from "@/lib/highlights/frames";
import { GTA6 } from "@/lib/highlights";
import { JUDGE_GRID } from "@/lib/highlights/judge";
import { reviewCut, reviewWindow } from "@/lib/highlights/review";
import { overallScore, rejection } from "@/lib/highlights/score";
import { stamp } from "@/lib/highlights/time";
import { parseVttToTranscript } from "@/lib/transcription/vtt";
import { probeVideo } from "@/lib/video/metadata";
import { OllamaVisionModel } from "@/lib/vision/ollama";
const [v, vtt, name, think, ...cuts] = process.argv.slice(2) as string[];
const meta = await probeVideo(v!);
const sent = buildSentences(parseVttToTranscript(readFileSync(vtt!, "utf8"), meta.durationSec));
const real = new OllamaVisionModel("http://127.0.0.1:11434", name!);
const model = { name: real.name, ready: () => real.ready(), ask: ((r: never) => real.ask({ ...(r as object), think: think === "think" } as never)) as typeof real.ask };
for (const c of cuts) {
  const [start, end] = c.split("-").map(Number) as [number, number];
  const w = reviewWindow({ start, end });
  const s = await contactSheets(v!, meta, `/tmp/claude-1000/s/125426226942/scratchpad/probe/rev-${c}-${think}`, { ...w, ...JUDGE_GRID });
  const t = Date.now();
  try {
    const r = await reviewCut(model, GTA6, w, s, sent);
    const sc = overallScore(r, GTA6);
    console.log(`\n== ${name} ${think} ${stamp(start)}-${stamp(end)} ${((Date.now() - t) / 1000).toFixed(0)}s score ${sc} complete=${r.complete} post=${r.worthPosting} -> ${rejection(r, sc, 65) ?? "OK"}\n"${r.title}" / "${r.hook}"\n${r.whatHappens}\n[seen] ${(r as unknown as { seen: string }).seen.slice(0, 700)}\n${JSON.stringify(r.scores)}`);
  } catch (e) { console.log(`\n== ${c} FAILED ${(e as Error).message.slice(0, 200)}`); }
}
