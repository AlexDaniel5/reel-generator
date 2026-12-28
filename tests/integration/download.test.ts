import { mkdtemp, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { YtdlpVideoSourceProvider } from "@/lib/youtube/ytdlp-provider";
import { videoUrl, ytdlpCalls } from "./support/app";

/** Download through the real provider, with three more tries and no waiting. */
async function download(id: string) {
  const workDir = await mkdtemp(path.join(path.dirname(process.env.FAKE_YTDLP_LOG!), "work-"));
  const provider = new YtdlpVideoSourceProvider(process.env.YTDLP_PATH!, {}, { workDir, retryDelaysMs: [0, 0, 0] });
  return { workDir, video: provider.getVideo(videoUrl(id), { captions: "skip" }) };
}

describe("a download YouTube refuses at first", () => {
  it.each([
    ["refused0001", 2],
    ["refused0003", 4],
  ])("succeeds without the user having to ask again (%s)", async (id, tries) => {
    const { video } = await download(id);
    const { localPath, dispose } = await video;
    expect((await stat(localPath)).size).toBeGreaterThan(0);
    expect(ytdlpCalls(id)).toEqual(Array(tries).fill("video"));
    await dispose();
  });

  it("is reported, and leaves nothing behind, when it is refused every time", async () => {
    const { video, workDir } = await download("refused0099");
    await expect(video).rejects.toMatchObject({
      code: "DOWNLOAD_FAILED",
      message: expect.stringMatching(/refused the download.*try again/),
    });
    expect(ytdlpCalls("refused0099")).toHaveLength(4);
    expect(await readdir(workDir)).toEqual([]);
  });
});

it.each(["private0002", "botchk00001"])("does not repeat a request that can't succeed (%s)", async (id) => {
  const { video } = await download(id);
  await expect(video).rejects.toThrow();
  expect(ytdlpCalls(id)).toEqual(["video"]);
});
