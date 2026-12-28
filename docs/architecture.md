# Architecture

[← Back to the README](../README.md)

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
    transcription/          TranscriptionProvider: mock, local, OpenAI Whisper;
                            clip.ts transcribes one reel for its subtitles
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

## Key abstractions

Each of these is an interface with more than one implementation, or room for one.

- `VideoSourceProvider` - `getVideo(url)` (mock / yt-dlp)
- `TranscriptionProvider` - `transcribe(videoPath, range?)` (mock / local / OpenAI)
- `ClipSelectionProvider` - `findClips(transcript, duration, opts)` (mock / Claude)
- `VisionModel` - `ask({ images, prompt, schema })` (Ollama / Claude)
- `VideoFramingStrategy` - `getCrop(video, segment)` (`CenterCropStrategy`; a
  future face/subject tracker implements the same interface)
- `StorageProvider` - `save/get/delete/...` (local; S3-ready)

## Rendering pipeline

```
Source video → transcribe the clip's range → trim (-ss/-t) → crop/reframe to 9:16 → scale 1080×1920
  → burn captions, and a title unless `VIDEO_FRAMING=blur` (ASS) → H.264/AAC → +faststart MP4
```

After transcription, the pipeline is a single, self-contained FFmpeg invocation
(`src/lib/video/render.ts`) and the job manager (`src/lib/jobs/manager.ts`) is
deliberately thin, so both can be lifted into a dedicated background worker with
minimal change.

## Security

- All user input is validated (Zod on API routes, URL parser, timestamp checks).
- FFmpeg/ffprobe/yt-dlp are invoked with `execFile` and argument arrays - never a
  shell string - so untrusted input can't be interpreted as a command.
- Filenames are sanitised; media access is confined to the `projects/` storage
  subtree with path-traversal rejection.
- API keys stay server-side.
