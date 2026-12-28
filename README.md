<h1 align="center">Reels Generator</h1>

<p align="center">
  Turn a long YouTube video into vertical clips with word-by-word captions, on your own machine.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> |
  <a href="#using-it"><strong>Using it</strong></a> |
  <a href="#optional-extras"><strong>Optional extras</strong></a> |
  <a href="#configuration"><strong>Configuration</strong></a> |
  <a href="#documentation"><strong>Documentation</strong></a>
</p>

<p align="center">
  <img src="docs/images/suggestions.png" alt="Three suggested clips, each with its times, title and score, above the caption style picker" width="800">
</p>

## What is it?

Reels Generator is a web app that you run locally. Paste a YouTube link and it downloads the
video, finds the moments worth posting and renders the ones you pick as 1080×1920 MP4s.

- **No API keys needed.** Clip selection and speech-to-text both run on your machine. Claude
  can choose the clips instead, if you add a key.
- **Captions in time with the speech.** Each clip's own sound is transcribed, and words
  light up as they are spoken. There are four styles, with adjustable colour, size and position.
- **Edit and re-render.** Change the start, end, title, captions or a single misheard word.
- **Made for gameplay too.** A vision model can watch GTA 6 footage, and there is a separate
  mode for Smash Ultimate.
- **Live streams.** It can follow a Kick stream and clip the moments chat reacts to.

## Quick start

You need **Linux x64** (WSL works) and **Node.js 22**. FFmpeg is included.

```bash
npm install
npm run setup:ytdlp      # video downloader
npm run setup:speech     # speech-to-text for captions (610 MB)
cp .env.example .env
npm run db:push          # creates the local database
npm run dev
```

Then open <http://localhost:3000>.

> [!IMPORTANT]
> yt-dlp needs a JavaScript runtime, or YouTube slows downloads to a crawl. It looks for
> [deno](https://deno.com) by default. To use Node.js instead, run this once:
>
> ```bash
> mkdir -p ~/.config/yt-dlp && echo "--js-runtimes node" >> ~/.config/yt-dlp/config
> ```

**Just want a look?** Skip both `setup` commands and set `VIDEO_SOURCE_PROVIDER="mock"` in
`.env`. Every link then gives a generated test video, with no downloads.

## Using it

1. Open the **Video → reels** tab and paste a YouTube link.
2. Choose the category that fits the video, then **Analyze Video**.
3. Tick the clips you like, pick a caption style and press **Generate selected**.
4. Preview each clip, edit it if needed, and download the MP4.

| Category | For | How it finds clips |
|---|---|---|
| **Talking** | Podcasts, interviews, commentary | Reads the transcript for strong hooks and complete thoughts |
| **Smash Ultimate** | Tournament and gameplay footage | Listens for crowd pops, kill confirms and commentary |
| **GTA 6** | GTA 6 gameplay | A vision model watches the footage ([needs setup](#gta-6-highlights)) |

## Optional extras

### Better clip choices with Claude

Set these in `.env` and restart. Usage is billed to your Anthropic account.

```bash
CLIP_PROVIDER="anthropic"
AI_API_KEY="your-key"
```

### GTA 6 highlights

The local model is free and private, but needs an NVIDIA GPU with 24 GB of memory.

```bash
npm run setup:vision     # once, about 19 GB
npm run vision           # keep running in a second terminal
```

Without such a GPU, Claude can watch the footage instead. [More about GTA 6 highlights](docs/gta6-highlights.md)

### Live clipper

Use the **Live clipper** tab, or run it from the terminal:

```bash
npm run live -- kick.com/xqc
```

[More about the live clipper](docs/live-clipper.md)

## Configuration

Everything is set in `.env`. These are the settings people change most:

| Setting | Default | What it does |
|---|---|---|
| `CLIP_MIN_SECONDS` / `CLIP_MAX_SECONDS` | `10` / `30` | How long suggested clips can be |
| `MAX_CLIP_SUGGESTIONS` | `8` | Most suggestions per video |
| `VIDEO_FRAMING` | `blur` | `blur` cuts the sides off to cover most of the frame, with a blurred copy above and below and no title. `crop` zooms in to fill, `fit` shows the whole frame on a plain background |
| `SUBTITLES_ENABLED` | `1` | Whether new clips start with captions |
| `YTDLP_COOKIES_FROM_BROWSER` | empty | Browser to use for videos that need you signed in |

[All settings, requirements and PostgreSQL](docs/configuration.md)

## Documentation

| Page | What's in it |
|---|---|
| [Configuration](docs/configuration.md) | Settings, external tools, PostgreSQL |
| [Subtitles](docs/subtitles.md) | How captions are timed, styled, checked and corrected |
| [GTA 6 highlights](docs/gta6-highlights.md) | How the vision model picks moments, and how to measure it |
| [Live clipper](docs/live-clipper.md) | How stream moments are detected, and tuning |
| [Architecture](docs/architecture.md) | Project structure, rendering pipeline, security |
| [Testing](docs/testing.md) | Unit, integration and end-to-end tests, and CI |

## Development

Built with Next.js, TypeScript, Tailwind, Prisma and FFmpeg.

```bash
npm run typecheck
npm run lint
npm run test               # unit tests
npm run test:integration   # real jobs, database and FFmpeg
npm run test:e2e           # Playwright, in Chromium
npm run build && npm run start
```

## Limitations

- **English only** for YouTube captions and local speech-to-text.
- **One server per database.** Jobs run inside the web server. After a restart, unfinished
  renders resume, but unfinished analyses have to be submitted again.
- **Nothing is deleted for you.** Finished projects stay in `storage/` until you remove them.
- **No face tracking.** `blur` and `crop` always keep the centre of the frame.
- **No login.** It is meant for your own machine, not for the public internet.
