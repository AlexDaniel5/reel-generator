#!/usr/bin/env node
/**
 * Stand-in for the yt-dlp binary. The video id picks the scenario, and output,
 * file names and exit codes follow the real program so the provider's own
 * parsing is what gets tested.
 */
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const url = args.at(-1);
const id = new URL(url).searchParams.get("v");
const template = args[args.indexOf("-o") + 1];
const captionsOnly = args.includes("--skip-download");
appendFileSync(process.env.FAKE_YTDLP_LOG, `${captionsOnly ? "captions" : "video"} ${id}\n`);

const fail = (msg) => {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
};
const out = (ext) => template.replace("%(ext)s", ext);

if (id.startsWith("private")) fail(`[youtube] ${id}: Private video. Sign in if you've been granted access to this video`);
if (id.startsWith("botchk")) fail(`[youtube] ${id}: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies for the authentication.`);

if (captionsOnly) {
  if (id.startsWith("ratelim")) fail("Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests");
  if (id.startsWith("nocapt")) {
    console.log(`[info] ${id}: There are no subtitles for the requested languages`);
    process.exit(0);
  }
  if (id.startsWith("musonly")) {
    writeFileSync(out("en.vtt"), "WEBVTT\n\n00:00:01.000 --> 00:00:30.000\n \n[Music]\n");
    process.exit(0);
  }
  writeFileSync(out("en.vtt"), rollingCaptions());
  // The second track is refused after the first was saved: exits non-zero.
  if (id.startsWith("partial")) fail("Unable to download video subtitles for 'en-orig': HTTP Error 429: Too Many Requests");
  process.exit(0);
}

// "refused0002" is refused twice, then served.
if (id.startsWith("refused")) {
  const tries = readFileSync(process.env.FAKE_YTDLP_LOG, "utf8").split("\n").filter((l) => l === `video ${id}`).length;
  if (tries <= Number(id.slice(7))) fail("unable to download video data: HTTP Error 403: Forbidden");
}

copyFileSync(process.env.FAKE_YTDLP_VIDEO, out("mp4"));
console.log(JSON.stringify({ title: `Real video ${id}`, requested_downloads: [{ filepath: out("mp4") }] }));

/** ~55s of auto-captions in YouTube's scrolling format. */
function rollingCaptions() {
  const lines = [
    "the biggest mistake I made was", "building for a whole year alone",
    "nobody had asked for any of it", "so I called ten customers",
    "and nine of them said the same", "they wanted one single button",
    "that's why we deleted the rest", "and sales doubled in a month",
    "now let's look at the garden", "tomatoes need plenty of sun",
    "water them early every morning", "and never let the soil dry out",
  ];
  const t = (s) => new Date(s * 1000).toISOString().slice(11, 23);
  let vtt = "WEBVTT\nKind: captions\nLanguage: en\n\n";
  let prev = " ";
  lines.forEach((line, i) => {
    const start = i * 4.5 + 0.5;
    const end = start + 3.6;
    const [first, ...rest] = line.split(" ");
    const timed = first + rest.map((w, j) => `<${t(start + (j + 1) * 0.4)}><c> ${w}</c>`).join("");
    const pos = " align:start position:0%";
    vtt += `${t(start)} --> ${t(end)}${pos}\n${prev}\n${timed}\n\n`;
    vtt += `${t(end)} --> ${t(end + 0.01)}${pos}\n${line}\n \n\n`;
    prev = line;
  });
  return vtt;
}
