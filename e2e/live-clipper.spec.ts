import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "./support/fixtures";
import { E2E_STORAGE_DIR } from "./support/env";
import { isMp4 } from "./support/media";

const stored = (key: string) => path.join(E2E_STORAGE_DIR, key);
// The smallest thing a browser accepts as a JPEG isn't needed: only the bytes
// and headers of the thumbnail are checked.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

test.describe("live clipper", () => {
  test.setTimeout(60_000);

  test("opens first, and a saved clip can be watched and downloaded", async ({
    page, request, db, analyzedProject,
  }) => {
    const session = await db.liveSession.create({
      data: { channel: "somechannel", status: "stopped", endedAt: new Date() },
    });
    const base = `projects/live/${session.id}`;
    await mkdir(stored(base), { recursive: true });
    await copyFile(stored(analyzedProject.sourceVideo!.storagePath), stored(`${base}/c.mp4`));
    await writeFile(stored(`${base}/c.jpg`), JPEG);
    const now = new Date();
    await db.liveClip.create({
      data: {
        sessionId: session.id, kind: "funny", title: "Chat loses it", reason: "laughing", score: 80,
        peakAt: now, startAt: now, endAt: now, durationSec: 20, signals: "{}", chatSample: "[]",
        status: "ready", storagePath: `${base}/c.mp4`, thumbPath: `${base}/c.jpg`,
      },
    });

    await page.goto("/");
    await expect(page.getByRole("textbox", { name: "Kick channel" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Chat loses it" })).toBeVisible();

    const poster = await page.locator("video").getAttribute("poster");
    const thumb = await request.get(poster!);
    expect(thumb.status()).toBe(200);
    expect(thumb.headers()["content-type"]).toBe("image/jpeg");
    expect((await thumb.body()).equals(JPEG)).toBe(true);
    const named = await request.get(`${poster}?download=still`);
    expect(named.headers()["content-disposition"]).toBe('attachment; filename="still.jpg"');

    const href = await page.getByRole("link", { name: "Download", exact: true }).getAttribute("href");
    const clip = await request.get(href!);
    expect(clip.headers()).toMatchObject({
      "content-type": "video/mp4",
      "content-length": String((await clip.body()).length),
      "content-disposition": 'attachment; filename="Chat_loses_it.mp4"',
    });
    expect(isMp4(await clip.body())).toBe(true);
  });

  test("switching tabs keeps the open project, and a reload returns to it", async ({
    page, home, analyzedProject,
  }) => {
    await home.goto(analyzedProject.id);
    await expect(home.suggestionsHeading).toBeVisible();
    await page.getByRole("button", { name: "Live clipper" }).click();
    await expect(home.suggestionsHeading).toBeHidden();
    await home.openReelsTab();
    await expect(home.suggestionsHeading).toBeVisible();
    await page.reload();
    await expect(home.suggestionsHeading).toBeVisible();
  });

  test("its private logs can't be fetched through the media route", async ({ request }) => {
    await mkdir(stored("live-logs/s1"), { recursive: true });
    await mkdir(stored("projects"), { recursive: true });
    await writeFile(stored("live-logs/s1/chat.jsonl"), "private chat");
    for (const attempt of [
      "live-logs/s1/chat.jsonl",
      "projects/..%2flive-logs%2fs1%2fchat.jsonl",
      "projects/..%5clive-logs%5cs1%5cchat.jsonl",
      "projects/x/..%2f..%2flive-logs/s1/chat.jsonl",
    ]) {
      const res = await request.get(`/api/media/${attempt}`);
      expect(res.status(), attempt).toBe(404);
      expect(await res.text()).not.toContain("private chat");
    }
  });
});
