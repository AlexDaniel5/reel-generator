import type { TranscriptWord } from "@/types";

const RATE = 16_000;
const FRAME = RATE / 100; // samples in 10 ms

/** Only words next to a silence at least this long are adjusted. */
const PAUSE = 0.25;
/** A word this little louder than its surroundings can't be told apart from them. */
const MIN_CONTRAST_DB = 8;
/** Speech is what is louder than this much of the way from background to peak. */
const SPEECH_LEVEL = 0.55;
/** Quiet edges of a word (an "h", a fading vowel) lie outside its loud part. */
const LEAD = 0.04;
const TAIL = 0.06;

/** Loudness in dB of every 10 ms, lightly smoothed. */
function loudness(pcm: Int16Array): Float32Array {
  const db = new Float32Array(Math.floor(pcm.length / FRAME));
  for (let i = 0; i < db.length; i++) {
    let sum = 0;
    for (let k = i * FRAME; k < (i + 1) * FRAME; k++) sum += pcm[k]! ** 2;
    db[i] = 10 * Math.log10(sum / FRAME + 1);
  }
  return db.map((v, i) => (v + (db[i - 1] ?? v) + (db[i + 1] ?? v)) / 3);
}

/**
 * Correct word times around pauses by listening to where the sound is.
 *
 * Speech models time the middle of a sentence well, but let the last word before
 * a pause run on into it (0.2 s typically, 0.7 s at worst) and start the first
 * word after one early. On screen that is a word that stays lit after it was
 * said. `pcm` is 16 kHz mono; times are seconds from its beginning.
 */
export function alignToSound(words: TranscriptWord[], pcm: Int16Array): TranscriptWord[] {
  const db = loudness(pcm);
  return words.map((w, i) => {
    const pauseBefore = i === 0 || w.start - words[i - 1]!.end >= PAUSE;
    const pauseAfter = i === words.length - 1 || words[i + 1]!.start - w.end >= PAUSE;
    // A long word before a short gap has usually swallowed a pause as well.
    const drawnOut = w.end - w.start > 0.2 + 0.07 * w.text.length;
    if (!pauseBefore && !pauseAfter && !drawnOut) return w;

    const from = Math.floor(w.start * 100);
    const to = Math.min(db.length - 1, Math.ceil(w.end * 100));
    const around = [...db.subarray(Math.max(0, from - 150), to + 150)].sort((a, b) => a - b);
    const background = around[Math.floor(around.length / 10)] ?? 0;
    const peak = Math.max(...db.subarray(from, to + 1));
    if (to <= from || peak - background < MIN_CONTRAST_DB) return w;

    const speech = background + (peak - background) * SPEECH_LEVEL;
    let first = from;
    while (db[first]! < speech) first++;
    let last = to;
    while (db[last]! < speech) last--;

    const start = pauseBefore ? Math.max(w.start, first / 100 - LEAD) : w.start;
    const end = pauseAfter || drawnOut ? Math.min(w.end, (last + 1) / 100 + TAIL) : w.end;
    return { ...w, start: +start.toFixed(3), end: +Math.max(end, start + 0.08).toFixed(3) };
  });
}

/** The samples of a 16-bit mono WAV file. */
export function wavSamples(file: Buffer): Int16Array {
  const data = file.indexOf("data") + 8;
  const length = Math.floor((file.length - data) / 2);
  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i++) pcm[i] = file.readInt16LE(data + i * 2);
  return pcm;
}
