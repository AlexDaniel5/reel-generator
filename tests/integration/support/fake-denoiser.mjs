#!/usr/bin/env node
/**
 * Stands in for sherpa-onnx-offline-denoiser. It "cleans" too much: whatever is loud
 * in the FAKE_DENOISER_REMOVES-th beep is gone, so that the recognizer misses it.
 */
import { readFileSync, writeFileSync } from "node:fs";

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`)).slice(name.length + 3);
const wav = readFileSync(arg("input-wav"));
const data = wav.indexOf("data") + 8;
let beep = 0;
let quiet = Infinity;
for (let i = data; i + 1 < wav.length; i += 2) {
  const loud = Math.abs(wav.readInt16LE(i)) > 3000;
  if (loud && quiet > 1600) beep++;
  quiet = loud ? 0 : quiet + 1;
  if (beep === Number(process.env.FAKE_DENOISER_REMOVES)) wav.writeInt16LE(0, i);
}
writeFileSync(arg("output-wav"), wav);
