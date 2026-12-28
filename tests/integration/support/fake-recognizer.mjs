#!/usr/bin/env node
/**
 * Stands in for sherpa-onnx-offline. It really listens: every beep in the file
 * is reported as the word "beep", at the moment it is heard. So a test that
 * finds its captions on time has checked the audio the app cut out, too.
 *
 * With FAKE_RECOGNIZER_WORDS each pitch is a word: 300 Hz the first, 400 Hz the
 * second, and so on.
 */
import { appendFileSync, readFileSync } from "node:fs";

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
appendFileSync(process.env.FAKE_RECOGNIZER_LOG, `${files.length}\n`);
if (process.env.FAKE_RECOGNIZER_FAILS) {
  console.error("out of memory");
  process.exit(1);
}
const vocabulary = process.env.FAKE_RECOGNIZER_WORDS?.split(" ");
for (const file of files) {
  const wav = readFileSync(file);
  const data = wav.indexOf("data") + 8;
  const step = 160; // 10 ms at 16 kHz
  const beeps = [];
  for (let i = 0; data + (i + 1) * step * 2 <= wav.length; i++) {
    let peak = 0;
    for (let k = 0; k < step; k++) peak = Math.max(peak, Math.abs(wav.readInt16LE(data + (i * step + k) * 2)));
    if (peak < 3000) continue;
    const t = i / 100;
    const last = beeps[beeps.length - 1];
    if (last && t - last.end < 0.05) last.end = t + 0.01;
    else beeps.push({ start: t, end: t + 0.01 });
  }
  for (const b of beeps) {
    const at = (t) => wav.readInt16LE(data + Math.round(t * 16000) * 2);
    let rises = 0;
    for (let t = b.start + 0.05; t < b.start + 0.25; t += 1 / 16000) if (at(t) < 0 && at(t + 1 / 16000) >= 0) rises++;
    b.word = vocabulary?.[Math.round((rises / 0.2 - 300) / 100)] ?? "beep";
  }
  console.log(JSON.stringify({
    text: beeps.map((b) => b.word).join(" "),
    tokens: beeps.flatMap((b) => [` ${b.word.slice(0, 1)}`, b.word.slice(1)]),
    timestamps: beeps.flatMap((b) => [b.start, b.start + 0.1]),
    durations: beeps.flatMap((b) => [0.1, b.end - b.start - 0.1]),
  }));
}
