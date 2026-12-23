import { describe, it, expect } from "vitest";
import type { Transcript } from "@/types";
import { parseVttToTranscript } from "./vtt";
import { tokenKind, tokenize } from "./tokens";

/*
 * The fixtures copy the exact structure of files yt-dlp saves from YouTube
 * (checked against real downloads from 2017-2025) with our own words in them:
 * a line holding one space, a 10ms "hold" cue between lines, every line shown
 * again above the next one, and inline timings only on the new line.
 */
const HEADER = "WEBVTT\nKind: captions\nLanguage: en\n\n";

const ROLLING = `${HEADER}00:00:00.320 --> 00:00:02.840 align:start position:0%
 
welcome<00:00:00.640><c> back</c><00:00:00.960><c> to</c><00:00:01.120><c> the</c><00:00:01.280><c> show</c>

00:00:02.840 --> 00:00:02.850 align:start position:0%
welcome back to the show
 

00:00:02.850 --> 00:00:05.300 align:start position:0%
welcome back to the show
today<00:00:03.090><c> we</c><00:00:03.300><c> build</c><00:00:03.540><c> a</c><00:00:03.870><c> boat</c>

00:00:05.300 --> 00:00:05.310 align:start position:0%
today we build a boat
 

00:00:05.310 --> 00:00:07.789 align:start position:0%
today we build a boat
from<00:00:05.730><c> old</c><00:00:05.970><c> doors</c>
`;

const words = (t: Transcript) => t.segments.flatMap((s) => s.words ?? []);
const text = (t: Transcript) => words(t).map((w) => w.text).join(" ");

/** Invariants every caller (sentence detection, caption cues) relies on. */
function expectWellFormed(t: Transcript) {
  const ws = words(t);
  ws.forEach((w, i) => {
    expect(w.text).toBe(w.text.trim());
    expect(w.end).toBeGreaterThan(w.start);
    if (i > 0) expect(w.start).toBeGreaterThanOrEqual(ws[i - 1]!.start);
  });
}

describe("YouTube auto-captions", () => {
  it("emits each scrolling line once, as single words", () => {
    const t = parseVttToTranscript(ROLLING, 60);
    expect(text(t)).toBe("welcome back to the show today we build a boat from old doors");
    for (const w of words(t)) expect(w.text).not.toMatch(/\s/);
    expectWellFormed(t);
  });

  it("keeps the exact start time of every word", () => {
    const starts = words(parseVttToTranscript(ROLLING, 60)).map((w) => [w.text, w.start]);
    expect(starts.slice(0, 7)).toEqual([
      ["welcome", 0.32], ["back", 0.64], ["to", 0.96], ["the", 1.12], ["show", 1.28],
      ["today", 2.85], ["we", 3.09],
    ]);
  });

  it("leaves a visible pause after the last word of a line instead of filling it", () => {
    const ws = words(parseVttToTranscript(ROLLING, 60));
    const show = ws.find((w) => w.text === "show")!;
    expect(show.end).toBeLessThan(1.8); // next word starts at 2.85
  });

  it("keeps a one-word line, which YouTube writes without inline timings", () => {
    const vtt = `${HEADER}00:00:01.000 --> 00:00:02.000 align:start position:0%
 
did<00:00:01.200><c> it</c><00:00:01.400><c> work</c>

00:00:02.000 --> 00:00:02.010 align:start position:0%
did it work
 

00:00:02.010 --> 00:00:06.000 align:start position:0%
did it work
yes

00:00:06.000 --> 00:00:06.010 align:start position:0%
yes
 

00:00:06.010 --> 00:00:08.000 align:start position:0%
yes
it<00:00:06.200><c> did</c>
`;
    const t = parseVttToTranscript(vtt, 10);
    expect(text(t)).toBe("did it work yes it did");
    const yes = words(t).find((w) => w.text === "yes")!;
    expect(yes.start).toBeCloseTo(2.01);
    expect(yes.end).toBeLessThan(3); // not stretched over the 4s cue
  });

  it("keeps a line the speaker really does say twice in a row", () => {
    const vtt = `${HEADER}00:00:01.000 --> 00:00:02.000
 
let's<00:00:01.300><c> go</c>

00:00:02.000 --> 00:00:02.010
let's go
 

00:00:02.010 --> 00:00:03.000
let's go
let's<00:00:02.300><c> go</c>

00:00:03.000 --> 00:00:03.010
let's go
 
`;
    expect(text(parseVttToTranscript(vtt, 5))).toBe("let's go let's go");
  });

  it("does not treat a repeat after the screen has cleared as carried over", () => {
    const vtt = `${HEADER}00:00:01.000 --> 00:00:01.500
 
hello<00:00:01.200><c> there</c>

00:00:01.500 --> 00:00:01.510
hello there
 

00:00:09.000 --> 00:00:09.500
hello there
`;
    expect(text(parseVttToTranscript(vtt, 12))).toBe("hello there hello there");
  });

  it("handles tools that strip the single-space lines or use CRLF", () => {
    const expected = text(parseVttToTranscript(ROLLING, 60));
    expect(text(parseVttToTranscript(ROLLING.replace(/^ $/gm, ""), 60))).toBe(expected);
    expect(text(parseVttToTranscript(ROLLING.replace(/\n/g, "\r\n"), 60))).toBe(expected);
    expect(text(parseVttToTranscript(`\uFEFF${ROLLING}`, 60))).toBe(expected);
  });

  it("de-duplicates scrolling captions whose inline timings were removed", () => {
    const plain = ROLLING.replace(/<[^>]+>/g, "");
    expect(text(parseVttToTranscript(plain, 60))).toBe(text(parseVttToTranscript(ROLLING, 60)));
  });

  it("reads older files that nest colour classes and carry a style header", () => {
    const vtt = `WEBVTT
Kind: captions
Language: en
Style:
::cue(c.colorCCCCCC) { color: rgb(204,204,204);
 }
##

00:00:00.000 --> 00:00:02.000 align:start position:0%
 
force<c.colorE5E5E5><00:00:00.360><c> equals</c></c><c.colorCCCCCC><00:00:00.690><c> mass</c></c>

00:00:02.000 --> 00:00:02.010 align:start position:0%
force<c.colorE5E5E5> equals</c><c.colorCCCCCC> mass
 </c>

00:00:02.010 --> 00:00:04.000 align:start position:0%
force<c.colorE5E5E5> equals</c><c.colorCCCCCC> mass
times</c><00:00:02.500><c> acceleration</c>
`;
    const t = parseVttToTranscript(vtt, 5);
    expect(text(t)).toBe("force equals mass times acceleration");
    expectWellFormed(t);
  });

  it("splits a multi-word chunk that has only one timestamp", () => {
    const vtt = `${HEADER}00:00:01.000 --> 00:00:03.000
 
New York<00:00:01.800><c> is big</c>
`;
    const ws = words(parseVttToTranscript(vtt, 5));
    expect(ws.map((w) => w.text)).toEqual(["New", "York", "is", "big"]);
    expect(ws[2]!.start).toBeCloseTo(1.8);
  });

  it("keeps [Music] and [ __ ] as single tokens", () => {
    const vtt = `${HEADER}00:00:01.000 --> 00:00:03.000
 
[Music]

00:00:03.000 --> 00:00:03.010
[Music]
 

00:00:03.010 --> 00:00:05.000
[Music]
what<00:00:03.300><c> the</c><00:00:03.500><c> [ __ ]</c><00:00:03.900><c> man</c>
`;
    expect(words(parseVttToTranscript(vtt, 6)).map((w) => w.text)).toEqual([
      "[Music]", "what", "the", "[__]", "man",
    ]);
  });
});

describe("uploaded subtitle tracks", () => {
  it("keeps repeated text in separate cues, spread across each cue", () => {
    const vtt = `WEBVTT

1
00:00:01.000 --> 00:00:03.000
No.

2
00:00:03.000 --> 00:00:05.000
No.

NOTE reviewed by the author
00 not a cue

3
00:00:05.000 --> 00:00:09.000
<i>Absolutely</i> not,
my friend.
`;
    const t = parseVttToTranscript(vtt, 10);
    expect(text(t)).toBe("No. No. Absolutely not, my friend.");
    expect(words(t).slice(2).map((w) => w.start)).toEqual([5, 6, 7, 8]);
  });

  it("decodes entities exactly once", () => {
    const vtt = `WEBVTT\n\n00:01.000 --> 00:03.000\nTom &amp; Jerry&#39;s &quot;R&amp;D&quot; &amp;lt;3&nbsp;ok\n`;
    expect(text(parseVttToTranscript(vtt, 5))).toBe(`Tom & Jerry's "R&D" &lt;3 ok`);
  });

  it("orders overlapping cues from two speakers without interleaving words", () => {
    const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nI think we should\n\n00:00:03.000 --> 00:00:06.000\nno wait listen\n`;
    const t = parseVttToTranscript(vtt, 8);
    expect(text(t)).toBe("I think we should no wait listen");
    expectWellFormed(t);
  });
});

describe("degenerate input", () => {
  it.each([
    ["empty file", ""],
    ["header only", HEADER],
    ["not VTT at all", "<html>429 Too Many Requests</html>"],
    ["cues with no text", `${HEADER}00:00:01.000 --> 00:00:02.000\n \n\n`],
  ])("%s yields no segments", (_name, vtt) => {
    expect(parseVttToTranscript(vtt, 30).segments).toEqual([]);
  });
});

describe("tokens", () => {
  it("separates annotations from speech", () => {
    expect(tokenize("[ __ ] that's (wild) >> yes")).toEqual(["[__]", "that's", "(wild)", ">>", "yes"]);
    expect(["[Music]", "♪", ">>", "[Laughter]", "[__]", "word"].map(tokenKind)).toEqual([
      "sound", "sound", "speaker", "reaction", "speech", "speech",
    ]);
  });
});
