import { describe, it, expect } from "vitest";
import { classifyMissingFile, classifyYtdlpError } from "./ytdlp-errors";

/** An execFile failure: the message holds the command line, stderr the output. */
const failure = (stderr: string, extra: object = {}) =>
  Object.assign(
    new Error(
      `Command failed: ./bin/yt-dlp --cookies /home/me/restricted/age/confirm.txt -o /app/storage/.work/removed/private video/source.%(ext)s`,
    ),
    { code: 1, stderr, ...extra },
  );
const classify = (stderr: string, hasAuth = false) =>
  classifyYtdlpError(failure(stderr), { hasAuth });

describe("classifyYtdlpError", () => {
  it.each([
    ["Private video. Sign in if you've been granted access to this video", "VIDEO_PRIVATE", /private/],
    ["Sign in to confirm your age. This video may be inappropriate for some users.", "VIDEO_AGE_RESTRICTED", /age-restricted/],
    ["Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser", "DOWNLOAD_FAILED", /not a bot/],
    ["Join this channel to get access to members-only content like this video", "DOWNLOAD_FAILED", /members only/],
    ["Premieres in 3 hours", "DOWNLOAD_FAILED", /hasn't aired/],
    ["The uploader has not made this video available in your country", "DOWNLOAD_FAILED", /country/],
    ["Unable to download API page: HTTP Error 429: Too Many Requests", "DOWNLOAD_FAILED", /limiting requests/],
    ["Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube", "DOWNLOAD_FAILED", /limiting requests/],
    ["unable to download video data: HTTP Error 403: Forbidden", "DOWNLOAD_FAILED", /refused.*try again.*update yt-dlp/],
    ["unable to write data: [Errno 28] No space left on device", "DOWNLOAD_FAILED", /disk space/],
    ["Video unavailable. This video has been removed by the uploader", "DOWNLOAD_FAILED", /unavailable/],
    ["Unable to download webpage: Failed to resolve 'www.youtube.com'", "NETWORK_ERROR", /network/],
    ["something nobody has seen before", "DOWNLOAD_FAILED", /could not be downloaded/],
  ])("%s", (text, code, message) => {
    const err = classify(`WARNING: storage usage: page confirm restricted\nERROR: [youtube] abc: ${text}`);
    expect(err.code).toBe(code);
    expect(err.message).toMatch(message);
  });

  it("never lets words in the command line or file paths decide", () => {
    // The path contains "age", "confirm", "restricted", "removed" and "private video".
    expect(classify("ERROR: [youtube] abc: something new").message).toMatch(/could not be downloaded/);
  });

  it("gives different advice once an account is already configured", () => {
    const text = "ERROR: [youtube] abc: Sign in to confirm you're not a bot";
    expect(classify(text).message).toMatch(/YTDLP_COOKIES/);
    expect(classify(text, true).message).not.toMatch(/YTDLP_COOKIES/);
  });

  it("explains a missing binary and a timeout", () => {
    const missing = Object.assign(new Error("spawn"), { code: "ENOENT" });
    expect(classifyYtdlpError(missing, { hasAuth: false }).message).toMatch(/setup:ytdlp/);
    const slow = failure("", { killed: true, signal: "SIGTERM" });
    expect(classifyYtdlpError(slow, { hasAuth: false }).message).toMatch(/too long/);
  });
});

describe("classifyMissingFile", () => {
  it("recognises a skipped oversized download", () => {
    expect(classifyMissingFile("File is larger than max-filesize (3e9 bytes > 2e9 bytes)").message).toMatch(/too large/);
  });
});
