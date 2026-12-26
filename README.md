# Reels Generator

Turn a YouTube video into vertical (9:16) short-form clips with automatic,
styled captions — powered by an AI clip-detection step and an FFmpeg rendering
pipeline. Built with Next.js (App Router), TypeScript, Tailwind, Prisma and
FFmpeg.

With the settings in `.env.example` it downloads real YouTube videos, takes the
words from their captions and picks clips with a built-in heuristic, so **no API
keys are needed**. Claude (better clip choices) and Whisper (videos without
captions) are optional. There is also a fully **offline mode** that uses a
generated test video, for trying the app without network access.

---

## What it does

1. Paste a YouTube URL → the app validates it and retrieves the video.
2. Gets the words with their timings, from the video's captions or from Whisper.
   If neither is available it stops and says so; it never makes up a transcript.
3. AI analyzes the transcript and suggests the best short-form segments
   (start/end, duration, transcript preview, title/hook, score, reason).
4. Select one or more clips and generate vertical 1080×1920 MP4s:
   - center-crop / reframe to 9:16,
   - word/phrase-timed captions in one of four styles,
   - hook/title overlay.
5. Preview each clip, edit start/end, title, and caption style, re-render, and
   download the finished MP4.

Processing runs as background jobs with a live status/progress UI (polling).

---

## Quick start

```bash
# 1. Install dependencies (also generates the Prisma client)
npm install

# 2. Fetch the yt-dlp binary into ./bin (Linux build; see "requirements" below)
npm run setup:ytdlp

# 3. Create your env file and initialise the dev database (SQLite)
cp .env.example .env
npm run db:push

# 4. Run the dev server
npm run dev
# open http://localhost:3000
```

To try it offline, skip step 2 and set `VIDEO_SOURCE_PROVIDER="mock"` in `.env`.
Every URL then produces a generated colour-bar video with a sample transcript.

### Other commands

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # next lint
npm run test        # vitest unit tests
npm run test:integration  # real jobs, database and FFmpeg (see Testing)
npm run test:e2e    # Playwright end-to-end tests (see Testing)
npm run build       # production build
npm run start       # run the production build
npm run db:studio   # inspect the database
```

---

## Environment variables

See `.env.example` for the full list. Key ones:

| Variable                 | Value in `.env.example` | Purpose |
|--------------------------|---------------------|---------|
| `DATABASE_URL`           | `file:./dev.db`     | Prisma connection string |
| `VIDEO_SOURCE_PROVIDER`  | `ytdlp`             | `ytdlp` (real download) or `mock` (generated video) |
| `YTDLP_PATH`             | `./bin/yt-dlp`      | Path to the yt-dlp binary |
| `TRANSCRIPTION_PROVIDER` | `mock`              | For videos without captions: `openai` (Whisper) transcribes them; with `mock` they fail with a clear message |
| `TRANSCRIPTION_API_KEY`  | —                   | Key for the OpenAI-compatible transcription API |
| `CLIP_PROVIDER`          | `mock`              | `mock` (heuristic) or `anthropic` (Claude) |
| `AI_API_KEY`             | —                   | Anthropic API key for clip detection |
| `AI_MODEL`               | `claude-opus-4-8`   | Model used for clip detection |
| `STORAGE_PROVIDER`       | `local`             | Storage backend (local filesystem) |
| `STORAGE_PATH`           | `./storage`         | Local storage root |
| `CLIP_MIN_SECONDS` / `CLIP_MAX_SECONDS` | `10` / `30` | Limits every suggested clip is kept within |
| `MAX_CLIP_SUGGESTIONS`   | `8`                 | Max suggestions per video |
| `VISION_PROVIDER`        | `ollama`            | Watches GTA 6 videos: `ollama` (local model) or `anthropic` (Claude, uses `AI_API_KEY`) |
| `HIGHLIGHT_MIN_SCORE`    | `65`                | GTA 6 moments scoring below this are turned down |
| `VIDEO_FRAMING`          | `fit`               | `fit` (whole frame on a plain background) or `crop` (zoom to fill) |
| `MAX_CONCURRENT_RENDERS` / `MAX_CONCURRENT_ANALYSES` | `2` / `2` | How many jobs run at once; the rest wait |

With a misspelled provider name or impossible limits, the server refuses to serve
any page and logs which setting is wrong, instead of quietly using a default.

API keys are read server-side only and are never exposed to the client.

---

## External services / requirements

- **FFmpeg / ffprobe** — bundled via the `ffmpeg-static` / `ffprobe-static` npm
  packages; no system install required.
- **Real YouTube download** (`VIDEO_SOURCE_PROVIDER=ytdlp`) — requires the
  [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) binary on `PATH`. The app does not
  bypass authentication, DRM, or age/region restrictions; private, age-restricted
  and unavailable videos surface as clear user-facing errors.
  - **A JavaScript runtime** ([`deno`](https://deno.com), the default — or `node`
    / `bun`) must also be on `PATH`. yt-dlp uses it to solve YouTube's
    n-signature challenge; **without it, YouTube throttles the download to a
    crawl** and large videos (e.g. long 720p60 gameplay VODs) hang until the
    20-minute download timeout fires and fails with a generic "could not be
    downloaded" error. Install deno with `curl -fsSL https://deno.land/install.sh | sh`
    and ensure `~/.deno/bin` is on your `PATH`.
- **Real transcription** (`TRANSCRIPTION_PROVIDER=openai`) — an OpenAI Whisper
  (or compatible) API key.
- **Real AI clip detection** (`CLIP_PROVIDER=anthropic`) — an Anthropic API key.
- **GTA 6 highlights** — a local vision model (24 GB NVIDIA GPU) or an Anthropic
  API key. See [GTA 6 highlights](#gta-6-highlights).

---

## GTA 6 highlights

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
npx tsx --env-file=.env scripts/eval-highlights.ts video.mp4 tests/eval/labels.json \
  --captions video.vtt --cache /tmp/answers --render /tmp/reels
```

---

## Live clipper (Kick streams)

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
| `hls.ts` | Polls the HLS playlist itself and keeps a rolling buffer of segments tagged with their `PROGRAM-DATE-TIME` — the shared clock for video, audio and chat. Refreshes expired URLs, survives stalls/offline/sequence resets. |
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

Defaults were tuned on 95 minutes of xQc's stream (Dec 15–16, 2026): threshold 50
yields ~8 clips/hour of clear reaction waves. Settings: see `LIVE_*` in `.env.example`.

**Known limits:** no transcript (no API keys configured), so live clips have no
burned-in captions and titles come from what chat said about the moment. Twitch /
YouTube Live are not wired up (Kick only).

---

## Using PostgreSQL

The default runnable configuration uses **SQLite** so the app works without
Docker or a running database. To use PostgreSQL:

1. In `prisma/schema.prisma`, change `datasource.provider` from `"sqlite"` to
   `"postgresql"`.
2. Set `DATABASE_URL` to a postgres connection string in `.env`.
3. Run `npm run db:push`.

The schema is provider-agnostic (JSON payloads are stored as text), so this is a
one-line change.

---

## Project structure

```
prisma/schema.prisma        Project / SourceVideo / Transcript /
                            ClipSuggestion / GeneratedClip / Job models

src/
  app/
    page.tsx                landing page (renders the client app)
    layout.tsx, globals.css dark, creator-tool UI shell
    api/
      projects/             create project + fetch detail
      projects/[id]/clips/  generate clips from suggestions
      clips/[id]/           get / edit (PATCH) a clip
      clips/[id]/render/    re-render a clip
      jobs/[id]/            job status polling
  pages/api/media/          stream stored media (Range + download)
  components/               React UI (URL form, progress, cards, editor)
  lib/
    config.ts               typed env configuration
    errors.ts, logger.ts    typed errors + structured logging
    db.ts                   Prisma client
    youtube/                VideoSourceProvider: url parsing, mock, yt-dlp
    transcription/          TranscriptionProvider: mock, OpenAI Whisper
    ai/                     ClipSelectionProvider: heuristic mock, Claude
    vision/                 VisionModel: local (Ollama), Claude
    highlights/             finds gameplay highlights by watching the video
      profiles/             what matters in each game (GTA 6)
    video/                  ffmpeg exec, ffprobe metadata, framing strategy,
                            caption/ASS generation, render pipeline
    storage/                StorageProvider: local filesystem
    jobs/                   in-process job manager (analysis + render), limits,
                            recovery and cleanup at startup
  server/
    services/               orchestration used by API routes
    http.ts                 JSON success/error envelope
  types/                    shared domain types
  utils/                    formatting, filename sanitisation, path safety

tests/integration/          Vitest integration tests (real FFmpeg and database)
assets/fonts/               fonts burned into the video, bundled so every machine
                            renders the same

e2e/                        Playwright end-to-end tests
  pages/                    page objects (HomePage, SuggestionRow, ClipCard)
  support/                  env, db/storage reset, fixtures, API + media helpers
  api/                      HTTP-contract tests (jobs, media Range, traversal)
```

### Key abstractions (all swappable via env)

- `VideoSourceProvider` — `getVideo(url)` (mock / yt-dlp)
- `TranscriptionProvider` — `transcribe(videoPath)` (mock / OpenAI)
- `ClipSelectionProvider` — `findClips(transcript, duration, opts)` (mock / Claude)
- `VisionModel` — `ask({ images, prompt, schema })` (Ollama / Claude)
- `VideoFramingStrategy` — `getCrop(video, segment)` (`CenterCropStrategy`; a
  future face/subject tracker implements the same interface)
- `StorageProvider` — `save/get/delete/...` (local; S3-ready)

### Caption styles

`classic`, `bold`, `minimal`, `highlight` — rendered as an ASS subtitle track and
burned in by FFmpeg, sized for the 1080×1920 output and readable on mobile.

---

## Testing

The suite has three layers. They are kept separate on purpose.

| Layer | Tool | Location | What it covers |
|---|---|---|---|
| Unit | Vitest | `src/**/*.test.ts` | Pure logic: URL parsing, framing math, caption parsing and layout, clip boundaries, storage path safety, UI state rules, the Claude provider against a local stand-in server |
| Integration | Vitest | `tests/integration/**/*.test.ts` | The real job manager, database, storage and FFmpeg: caption handling, edits during a render, restarts, limits, and pixel and sound checks on finished MP4s |
| End-to-end | Playwright | `e2e/**/*.spec.ts` | Real user flows in Chromium against a production build, plus the HTTP contract of the API |

Each runner only collects its own location, so none picks up another's files.
The integration tests replace only YouTube, with a small script that behaves
like `yt-dlp`. They use a temporary database and storage folder, never yours.

### Running the tests

```bash
npm run test                      # unit tests
npm run test:integration          # integration tests (about 30s)
npx playwright install chromium   # first time only (Linux/WSL also: sudo npx playwright install-deps chromium)
npm run test:e2e                  # full e2e suite, headless
npm run test:e2e:ui               # Playwright UI mode (watch, time-travel debugging)
npm run test:e2e:report           # open the last HTML report
```

`npm run test:e2e` needs no setup beyond installing the browser. Playwright's
`webServer` runs these steps:

1. Reset the test database and storage.
2. Build the app.
3. Serve the app on port 3100.

It never attaches to an already-running dev server. That server would be using
`dev.db`.

### Why the e2e suite is deterministic

The suite always runs the offline **mock providers**. It never reads your
`.env` for this. Every variable the app reads is pinned in
`e2e/support/env.ts`.

- **Video:** the mock generates a real H.264/AAC test-pattern video with FFmpeg.
  Its length comes from a hash of the video ID. The test IDs in
  `e2e/support/urls.ts` all hash to ~70s, so analysis takes seconds.
- **Transcript and clip suggestions:** the transcript is synthetic and the clip
  heuristic is deterministic, so the same URL always yields the same
  suggestions.
- **Error paths:** the test-only `MOCK_PRIVATE_VIDEO_IDS` setting makes chosen IDs
  fail exactly as a private YouTube video does. It is empty by default.
- **Network and keys:** no network access and no API keys are needed.

### Isolation

| Resource | Development | E2E |
|---|---|---|
| Database | `prisma/dev.db` | `prisma/e2e.db`, deleted and recreated from the schema before each run, removed afterwards |
| Media storage | `./storage` | `./.e2e-storage`, wiped before each run, removed afterwards |
| Server | `:3000` (dev) | `:3100` (production build) |

### What the e2e suite covers

- **Happy path:** submit a URL and watch job progress, then check:
  - the suggestions list
  - a clip rendered with a chosen caption style
  - the in-browser preview: metadata loads and the duration matches
  - the downloaded MP4: non-empty, has an `ftyp` header, and its duration checked with ffprobe
- **Editing:** change start/end, title and caption style, re-render, then
  reload. The UI, the API and the re-rendered file (checked with ffprobe) all
  reflect the edit. An end time before the start is rejected without a
  request being sent.
- **Input validation:** these inputs each show the exact user-facing message
  and create no project, which is checked against the database:
  - malformed URLs
  - non-http schemes
  - YouTube URLs with no valid video ID
  - non-YouTube hosts

  Empty and whitespace-only input never sends a request.
- **Error handling:** a private video shows a clear error. The error survives a
  reload, and "Start over" resets the form.
- **Several videos:** a second and third video in a row without "Start over",
  late replies about the previous video, a rejected URL while a project is open,
  and recovery after the server is briefly unreachable.
- **API** (Playwright `request` fixture):
  - Job polling: stages only move forward and progress never goes backwards.
  - Media Range support: 200, 206 for bounded, open-ended, suffix and over-long
    ranges, 416 past the end, and the sanitised `Content-Disposition` header.
  - Path traversal: attempts using encoded `/`, `\` and double-encoded
    separators are rejected with a 4xx and leak no file contents.

### Conventions

- **Selectors:** elements are selected by role or label first. A small set of
  `data-testid`s is used only where an element has no accessible name: the
  error banner, job progress, suggestion rows and clip card parts. Page objects
  in `e2e/pages` own all selectors.
- **No fixed sleeps:** tests use web-first assertions and `expect.poll` on real
  state (job status, clip status, video `readyState`).
- **Timeouts:** the default is 30s per test and 10s per assertion. Groups that
  render video raise their own limit with `test.setTimeout`. There is no single
  large global timeout.
- **Serial runs:** jobs run in the server process and FFmpeg is CPU-bound, so
  the suite uses one worker. Every test creates its own project, so order
  doesn't matter.
- **Failure artifacts:** traces, screenshots and video are kept only for failed
  tests.

### CI

`.github/workflows/ci.yml` runs on every push and pull request, in this order:

1. typecheck
2. lint
3. Vitest unit tests
4. Vitest integration tests
5. Playwright (Chromium)

If the run fails, the HTML report and `test-results/` (traces, screenshots,
videos) are uploaded as the `playwright-report` artifact. Open a trace with
`npx playwright show-trace <trace.zip>` or at trace.playwright.dev.

### Not covered by automated tests

- **Real providers:** yt-dlp, Whisper and Claude need network access and keys,
  and their results are not deterministic.
- **Whether a clip is interesting:** the tests check that clips are complete,
  correctly timed and within limits, not that they are good. For GTA 6,
  `scripts/eval-highlights.ts` measures that on real footage.
- **Other browsers:** Firefox and WebKit are not run yet. The suite is
  Chromium-only for now.

---

## Security notes

- All user input is validated (Zod on API routes, URL parser, timestamp checks).
- FFmpeg/ffprobe/yt-dlp are invoked with `execFile` and argument arrays — never a
  shell string — so untrusted input can't be interpreted as a command.
- Filenames are sanitised; media access is confined to the `projects/` storage
  subtree with path-traversal rejection.
- API keys stay server-side.

---

## Rendering pipeline

```
Source video → trim (-ss/-t) → crop/reframe to 9:16 → scale 1080×1920
  → burn captions + hook/title (ASS) → H.264/AAC → +faststart MP4
```

The pipeline is a single, self-contained FFmpeg invocation
(`src/lib/video/render.ts`) and the job manager (`src/lib/jobs/manager.ts`) is
deliberately thin, so both can be lifted into a dedicated background worker with
minimal change.

---

## Limitations

- **Jobs run in-process** (same Node process as the web server) — fine for local
  dev and single-node use; move to a real queue/worker for production scale. Run
  only one server per database. After a restart, unfinished renders resume and
  unfinished analyses are marked as failed so they can be submitted again.
- **English captions only** are read from YouTube.
- **Finished projects are kept forever.** Nothing deletes old source videos or
  clips from `storage/`; only abandoned partial downloads are cleaned up.
- **Center-crop only** for reframing — no face/subject tracking yet (the
  `VideoFramingStrategy` interface is the extension point).
- **SQLite by default** for zero-setup local runs; see "Using PostgreSQL".
- **Local filesystem storage** only (the `StorageProvider` interface is ready for
  an S3 implementation).
- No authentication, billing, or analytics (intentionally out of scope).
