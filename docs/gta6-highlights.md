# GTA 6 highlights

[← Back to the README](../README.md)

Projects in the **GTA 6** category don't go through the transcript engine. A
vision model watches the footage and decides what, if anything, is worth posting:

1. **Survey.** One small frame every 2 seconds across the whole video, a minute
   at a time, with what was said. The model notes what might be a moment.
2. **Judge.** Each noted moment is studied at about a frame a second, from 12
   seconds before to 8 after. The model says what happens, points to the frames
   that show it, picks the cut, and scores entertainment, surprise, payoff, hook,
   context, visual interest, replay and shareability.
3. **Reject.** Code combines the scores (0-100) and turns a moment down if no
   frame shows the event, the model wouldn't post it, one key score is too low, or
   the total is below `HIGHLIGHT_MIN_SCORE`.
4. **Check.** What is left is looked at again, two frames a second around the key
   instant, to correct or reject descriptions that don't match the picture.

Loudness is not part of any score. The three biggest unexplained changes in sound
or picture get one look each from the judge, and quiet instants are used to place
cuts. The number of clips isn't fixed and can be zero. Moments that were turned
down are listed under the suggestions with the reason.

It needs a vision model, and says so if there isn't one:

```bash
npm run setup:vision   # once: downloads Ollama and the model (about 19 GB) into bin/ollama
npm run vision         # keep running in a second terminal
```

The local model is free and private but needs an NVIDIA GPU with 24 GB, and uses
about 18 GB of it while a video is analyzed. Close games and other heavy programs
first: when the GPU's memory runs out, an analysis takes many times longer. To
use Claude instead, set `VISION_PROVIDER="anthropic"` and `AI_API_KEY`; that costs
money per video and sends frames to Anthropic.

To support another game, add a profile next to
`src/lib/highlights/profiles/gta6.ts`. To measure a change, run it on real
footage against hand-written labels (`tests/eval/`):

```bash
npx tsx --env-file=.env scripts/eval-highlights.ts video.mp4 tests/eval/gta6-cross-map-speedrun.json \
  --captions video.vtt --cache /tmp/answers --render /tmp/reels
```
