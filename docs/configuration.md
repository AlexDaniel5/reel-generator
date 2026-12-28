# Configuration

[← Back to the README](../README.md)

Settings are read from `.env`. [`.env.example`](../.env.example) lists and explains all of
them; these are the ones you are most likely to change.

## Environment variables

| Variable                 | Value in `.env.example` | Purpose |
|--------------------------|---------------------|---------|
| `DATABASE_URL`           | `file:./dev.db`     | Prisma connection string |
| `VIDEO_SOURCE_PROVIDER`  | `ytdlp`             | `ytdlp` (real download) or `mock` (generated video) |
| `YTDLP_PATH`             | `./bin/yt-dlp`      | Path to the yt-dlp binary |
| `TRANSCRIPTION_PROVIDER` | `local`             | Speech-to-text for subtitles, and for videos without captions: `local` (this machine), `openai` (Whisper API) or `mock` (none). See [Subtitles](subtitles.md) |
| `SUBTITLES_ENABLED`      | `1`                 | Whether new reels start with subtitles; each reel can be switched in the UI |
| `TRANSCRIPTION_API_KEY`  | -                   | Key for the OpenAI-compatible transcription API |
| `CLIP_PROVIDER`          | `mock`              | `mock` (heuristic) or `anthropic` (Claude) |
| `AI_API_KEY`             | -                   | Anthropic API key for clip detection |
| `AI_MODEL`               | `claude-opus-4-8`   | Model used for clip detection |
| `STORAGE_PROVIDER`       | `local`             | Storage backend (local filesystem) |
| `STORAGE_PATH`           | `./storage`         | Local storage root |
| `CLIP_MIN_SECONDS` / `CLIP_MAX_SECONDS` | `10` / `30` | Limits every suggested clip is kept within |
| `MAX_CLIP_SUGGESTIONS`   | `8`                 | Max suggestions per video |
| `VISION_PROVIDER`        | `ollama`            | Watches GTA 6 videos: `ollama` (local model) or `anthropic` (Claude, uses `AI_API_KEY`) |
| `HIGHLIGHT_MIN_SCORE`    | `65`                | GTA 6 moments scoring below this are turned down |
| `VIDEO_FRAMING`          | `blur`              | `blur` (sides cut off, blurred copy above and below, no title), `crop` (zoom to fill) or `fit` (whole frame on a plain background) |
| `MAX_CONCURRENT_RENDERS` / `MAX_CONCURRENT_ANALYSES` | `2` / `2` | How many jobs run at once; the rest wait |

With a misspelled provider name or impossible limits, the server refuses to serve
any page and logs which setting is wrong, instead of quietly using a default.

API keys are read server-side only and are never exposed to the client.

## External services and requirements

- **FFmpeg / ffprobe** - bundled via the `ffmpeg-static` / `ffprobe-static` npm
  packages; no system install required.
- **Real YouTube download** (`VIDEO_SOURCE_PROVIDER=ytdlp`) - requires the
  [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) binary, which `npm run setup:ytdlp` puts
  in `bin/` (`YTDLP_PATH` points to it). The app does not
  bypass authentication, DRM, or age/region restrictions; private, age-restricted
  and unavailable videos surface as clear user-facing errors.
  - **YouTube sometimes refuses the first download of a video** (HTTP 403) and serves
    it moments later. The app tries again by itself for up to a minute before it
    reports a failure.
  - **A JavaScript runtime** is needed too. yt-dlp uses it to solve YouTube's
    n-signature challenge; **without it, YouTube throttles the download to a
    crawl** and large videos (e.g. long 720p60 gameplay VODs) hang until the
    20-minute download timeout fires and fails with a generic "could not be
    downloaded" error. yt-dlp looks only for [`deno`](https://deno.com) unless told
    otherwise. Either install deno and have it on your `PATH`, or let yt-dlp use the
    Node.js you already have:

    ```bash
    mkdir -p ~/.config/yt-dlp && echo "--js-runtimes node" >> ~/.config/yt-dlp/config
    ```

    `./bin/yt-dlp -v 2>&1 | grep "JS runtimes"` shows which one it found.
- **Speech-to-text** (`TRANSCRIPTION_PROVIDER=local`) - `npm run setup:speech`
  installs [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), the Parakeet TDT 0.6B
  Ultra model (Moondream's further training of NVIDIA's
  [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), CC BY 4.0), the
  Silero voice detector, the GTCRN noise remover and NVIDIA's
  [Nemotron 3 speaker model](https://huggingface.co/nvidia/Nemotron-3-Diarization)
  (OpenMDW) into `bin/speech`. Run it again to upgrade an older install. It uses the CPU
  and one to two GB of memory, for one video at a time. The program for the speaker model
  is a nightly build; if it can't be had, speakers aren't told apart and all else works.
  On other systems, use `openai` with an OpenAI Whisper (or compatible) key.
- **Real AI clip detection** (`CLIP_PROVIDER=anthropic`) - an Anthropic API key.
- **GTA 6 highlights** - a local vision model (24 GB NVIDIA GPU) or an Anthropic
  API key. See [GTA 6 highlights](gta6-highlights.md).

## Using PostgreSQL

The default runnable configuration uses **SQLite** so the app works without
Docker or a running database. To use PostgreSQL:

1. In `prisma/schema.prisma`, change `datasource.provider` from `"sqlite"` to
   `"postgresql"`.
2. Set `DATABASE_URL` to a postgres connection string in `.env`.
3. Run `npm run db:push`.

The schema is provider-agnostic (JSON payloads are stored as text), so this is a
one-line change.
