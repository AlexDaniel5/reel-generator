/**
 * Run highlight detection on real footage and compare it with hand labels.
 *
 *   npx tsx --env-file=.env scripts/eval-highlights.ts <video.mp4> <labels.json> [--captions x.vtt] [--out report.json] [--cache dir] [--render dir]
 *
 * Unit tests show that the rules work. Only this shows whether the taste is any
 * good, and only for the videos it has labels for.
 *
 * With --cache, a question the model has already answered isn't asked again, so
 * after changing the judge only the judge runs. With --render, the recommended
 * clips are rendered as finished reels, because the way to know is to watch them.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "@/lib/config";
import { findHighlights, GTA6 } from "@/lib/highlights";
import { stamp } from "@/lib/highlights/time";
import { parseVttToTranscript } from "@/lib/transcription/vtt";
import { getVisionModel, type VisionModel } from "@/lib/vision";
import { z } from "zod/v4";
import { probeVideo } from "@/lib/video/metadata";
import { renderClip } from "@/lib/video/render";

interface Labels {
  title: string;
  moments: { start: number; end: number; at: number; grade: "strong" | "ok"; what: string }[];
  loudnessBaseline?: { clips: [number, number][] };
}
type Span = { start: number; end: number };

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { captions: { type: "string" }, out: { type: "string" }, cache: { type: "string" }, render: { type: "string" } },
});
const [video, labelFile] = positionals;
if (!video || !labelFile) throw new Error("usage: eval-highlights.ts <video.mp4> <labels.json>");

const labels = JSON.parse(readFileSync(labelFile, "utf8")) as Labels;
/** A clip shows a moment when it contains the moment's key instant. */
const shown = (clip: Span) => labels.moments.filter((m) => m.at >= clip.start && m.at <= clip.end);

function compare(name: string, clips: Span[]) {
  const strong = labels.moments.filter((m) => m.grade === "strong");
  const hits = (list: typeof strong) => list.filter((m) => clips.some((c) => shown(c).includes(m))).length;
  console.log(
    `${name}: ${clips.length} clips | show a labelled moment: ${clips.filter((c) => shown(c).length > 0).length}` +
      ` | strong moments found: ${hits(strong)}/${strong.length} | all moments found: ${hits(labels.moments)}/${labels.moments.length}`,
  );
}

function cached(inner: VisionModel, dir: string): VisionModel {
  mkdirSync(dir, { recursive: true });
  return {
    name: inner.name,
    ready: () => inner.ready(),
    async ask(request) {
      const hash = createHash("sha256").update(inner.name + request.system + request.prompt);
      hash.update(JSON.stringify(z.toJSONSchema(request.schema)));
      for (const image of request.images) hash.update(readFileSync(image));
      const file = path.join(dir, `${hash.digest("hex")}.json`);
      if (existsSync(file)) return request.schema.parse(JSON.parse(readFileSync(file, "utf8")));
      const answer = await inner.ask(request);
      writeFileSync(file, JSON.stringify(answer, null, 1));
      return answer;
    },
  };
}

const meta = await probeVideo(video);
const real = getVisionModel();
const model: VisionModel = values.cache ? cached(real, values.cache) : real;
await model.ready();
const transcript = values.captions
  ? parseVttToTranscript(readFileSync(values.captions, "utf8"), meta.durationSec)
  : null;
const started = Date.now();
let last = "";
const report = await findHighlights(
  model,
  GTA6,
  {
    sourcePath: video,
    meta,
    title: labels.title,
    transcript,
  },
  config.highlights,
  (stage) => {
    if (stage !== last) console.error(`${((Date.now() - started) / 1000).toFixed(0)}s ${stage}`);
    last = stage;
  },
);
if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2));

const line = (h: (typeof report.recommended)[number]) =>
  `${String(h.score).padStart(3)}  ${stamp(h.start)}-${stamp(h.end)} (${Math.round(h.end - h.start)}s) [${h.category}] ${h.title}\n     ${h.whatHappens}` +
  `\n     label: ${shown(h).map((m) => `${m.grade}: ${m.what}`).join(" / ") || "none"}`;
console.log(`\n${model.name}, ${((Date.now() - started) / 1000).toFixed(0)}s\n\nRECOMMENDED`);
for (const h of report.recommended) console.log(line(h));
console.log("\nREJECTED");
for (const h of report.rejected) console.log(`${line(h)}\n     why not: ${h.rejected}`);
console.log();
if (labels.loudnessBaseline) {
  compare("loudness (old)", labels.loudnessBaseline.clips.map(([start, end]) => ({ start, end })));
}
compare("this run", report.recommended);

if (values.render) {
  mkdirSync(values.render, { recursive: true });
  for (const [i, h] of report.recommended.entries()) {
    const outputPath = path.resolve(values.render, `${i + 1}-${stamp(h.start).replace(":", "m")}s.mp4`);
    await renderClip({
      sourcePath: path.resolve(video), metadata: meta, transcript, start: h.start, end: h.end, title: h.title,
      captionStyle: "classic", outputPath,
    });
    console.log(`rendered ${outputPath}`);
  }
}
