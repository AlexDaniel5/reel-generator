# Live clipper (Kick streams)

[← Back to the README](../README.md)

Monitors a live Kick stream (e.g. `kick.com/xqc`), detects entertainment peaks
and saves well-timed clips automatically.

```bash
npm run live                      # monitors LIVE_CHANNEL (default xqc), auto-restarts on crash; Ctrl+C to stop
npm run live -- kick.com/xqc --minutes 60
npm run dev                       # UI → "Live clipper" tab: start/stop, live stats, clips
```

**How it works** (`src/lib/live/`):

| Piece | What it does |
|---|---|
| `kick.ts` | Channel status + signed HLS URL; Kick's realtime chat endpoints. JSON calls go through the OS `curl` because Cloudflare fingerprints and blocks Node's TLS client. |
| `hls.ts` | Polls the HLS playlist itself and keeps a rolling buffer of segments tagged with their `PROGRAM-DATE-TIME` - the shared clock for video, audio and chat. Refreshes expired URLs, survives stalls/offline/sequence resets. |
| `chat.ts` | Kick's Centrifugo chat socket with reconnect/backoff, token-TTL refresh, silence watchdog, and a chat-history polling fallback. |
| `chat-features.ts` | Per-second, per-unique-user reaction counts (laugh / hype / shock / cringe / sad), "chat in unison", emote cores (`collectiblesGoldenKEKW` → `KEKW`). |
| `audio.ts` | One ffmpeg decode per segment → loudness/brightness frames + 64×36 motion/scene-cut frames. |
| `detector.ts` | Scores every second against robust rolling baselines (median/MAD). **Chat reaction is the trigger; audio and motion only boost it**, so a loud video or busy game scene alone never clips. Maps chat time back to content time (chat lag, auto-calibrated), snaps clip edges to audio pauses / scene cuts. |
| `planner.ts` | Merges follow-up reaction waves into one clip, drops duplicates, enforces an hourly budget. |
| `cutter.ts` / `monitor.ts` | Cuts the clip from the buffer (accurate re-encode + thumbnail), stores it, writes `LiveSession`/`LiveClip` rows and a heartbeat the UI reads. |

**Tuning against real data:** the monitor logs raw chat + audio features to
`storage/live-logs/<session>/`. Replay any session (or a past broadcast) through
the detector with different settings:

```bash
npm run live:replay -- <sessionId> --threshold 50 --lag 7 [--cut out/]
# build a dataset from a Kick VOD (chat replay + VOD audio/motion):
npx tsx --env-file=.env scripts/kick-vod-dataset.ts xqc <vodUuid> <fromSec> <durSec>
```

Defaults were tuned on 95 minutes of xQc's stream (Dec 15-16, 2026): threshold 50
yields ~8 clips/hour of clear reaction waves. Settings: see `LIVE_*` in `.env.example`.

**Known limits:** titles come from what chat said about the moment, not from the
speech. Twitch and YouTube Live are not wired up (Kick only).
