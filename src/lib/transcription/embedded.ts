import { runFfmpeg, runFfprobe } from "@/lib/video/ffmpeg";

/** Subtitles stored as text. The others (DVD, Blu-ray) are pictures. */
const TEXT_CODECS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);
/** What English is called in a video file, and tracks that don't say. */
const ENGLISH = /^(en|eng|en-.*|und|)$/i;

interface SubtitleStream {
  index: number;
  codec_name?: string;
  tags?: { language?: string };
  disposition?: { forced?: number };
}

/**
 * The subtitle track inside a video file as WebVTT, or null if it has none that can
 * be used. This is not what is painted into the picture: players show such a track
 * on request, and it isn't in the reel unless it is put there.
 */
export async function embeddedSubtitles(videoPath: string): Promise<string | null> {
  const { stdout } = await runFfprobe([
    "-v", "error", "-select_streams", "s", "-show_streams", "-print_format", "json", videoPath,
  ]);
  const { streams = [] } = JSON.parse(stdout) as { streams?: SubtitleStream[] };
  const usable = streams.filter(
    (s) =>
      TEXT_CODECS.has(s.codec_name ?? "") &&
      ENGLISH.test(s.tags?.language ?? "") &&
      !s.disposition?.forced, // only translates the odd foreign line
  );
  // One that says it is English before one that doesn't say.
  const best = usable.find((s) => /^en/i.test(s.tags?.language ?? "")) ?? usable[0];
  if (!best) return null;
  const vtt = await runFfmpeg(["-v", "error", "-i", videoPath, "-map", `0:${best.index}`, "-f", "webvtt", "-"]);
  return vtt.stdout;
}
