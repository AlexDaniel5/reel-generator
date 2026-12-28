import { test, expect } from "./support/fixtures";
import { analyzeVideo, clipStoragePath, getClip, renderClip } from "./support/api";
import { probeDuration } from "./support/media";
import { VIDEO_IDS, youtubeUrl } from "./support/urls";
import { writeFile } from "node:fs/promises";

test.describe("clip editing", () => {
  // Setup renders one clip; the edit renders it again.
  test.setTimeout(240_000);

  test("edits to start/end, title and caption style re-render and survive a reload", async ({
    home,
    page,
    request,
  }, testInfo) => {
    // Setup through the API so this test is about editing, not the happy path.
    const project = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.editing));
    const original = await renderClip(request, project.id, project.suggestions[0]!.id);

    await home.goto(project.id);
    const card = home.clip(0);
    await card.waitUntilReady();
    await expect(card.title).toHaveText(original.title);

    const edit = { title: "E2E edited title", start: 5, end: 15, captionStyle: "Minimal" };

    await test.step("edit and re-render", async () => {
      await card.openEditor();
      await card.edit(edit);
      const response = await card.saveAndRerender();
      expect(response.status()).toBe(200);
      await card.waitUntilReady();
    });

    const assertEditedCard = async () => {
      await expect(card.title).toHaveText(edit.title);
      await expect(card.captionStyleLabel).toHaveText("minimal");
      await expect(card.timecode).toHaveText("0:05-0:15");
    };

    await test.step("card shows the new values", assertEditedCard);

    await test.step("values persist after a reload", async () => {
      await page.reload();
      await card.waitUntilReady();
      await assertEditedCard();

      await card.openEditor();
      await expect(card.titleInput).toHaveValue(edit.title);
      await expect(card.startInput).toHaveValue("5");
      await expect(card.endInput).toHaveValue("15");
      await expect(card.captionStyle("Minimal")).toHaveAttribute("aria-checked", "true");
    });

    await test.step("the stored clip reflects the edit", async () => {
      const stored = await getClip(request, original.id);
      expect(stored).toMatchObject({
        title: edit.title,
        start: 5,
        end: 15,
        captionStyle: "minimal",
        status: "completed",
      });

      // The re-rendered file is the new 10s cut, not the original.
      const res = await request.get(`/api/media/${clipStoragePath(project.id, original.id)}`);
      expect(res.status()).toBe(200);
      const file = testInfo.outputPath("rerendered.mp4");
      await writeFile(file, await res.body());
      expect(Math.abs((await probeDuration(file)) - 10)).toBeLessThan(0.5);
    });

    await test.step("captions can be adjusted and previewed before rendering", async () => {
      await card.root.getByRole("radio", { name: "Large" }).click();
      await card.root.getByRole("radio", { name: "Top" }).click();
      await card.root.getByRole("button", { name: "Preview", exact: true }).click();
      const preview = card.root.getByTestId("caption-preview");
      await expect(preview).toHaveAttribute("data-busy", "false", { timeout: 30_000 });
      await expect
        .poll(() => preview.locator("video").evaluate((v: HTMLVideoElement) => [v.videoWidth, v.videoHeight]))
        .toEqual([540, 960]);
      expect((await getClip(request, original.id)).captionLook).toEqual({}); // only looked at so far

      await card.saveAndRerender();
      await card.waitUntilReady();
      await expect(card.captionStyleLabel).toHaveText("minimal · large · top");
      expect((await getClip(request, original.id)).captionLook).toEqual({ size: "large", position: "top" });
      await card.openEditor();
      await expect(card.root.getByRole("radio", { name: "Large" })).toHaveAttribute("aria-checked", "true");
    });

    await test.step("captions the video already has are kept if asked for", async () => {
      const existing = card.root.getByRole("radiogroup", { name: "Captions the video already has" });
      await expect(existing.getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "true");
      await existing.getByRole("radio", { name: "Keep" }).click();
      await card.saveAndRerender();
      await card.waitUntilReady();
      await expect(card.captionStyleLabel).toHaveText("minimal · large · top · keeps the video’s own");
      expect((await getClip(request, original.id)).captionLook).toEqual({
        size: "large",
        position: "top",
        existing: "keep",
      });
      // This video has none, so there is nothing to say about them.
      await expect(card.root.getByTestId("clip-note")).toHaveCount(0);
      await card.openEditor();
    });

    await test.step("captions can be turned off", async () => {
      await card.edit({ captionStyle: "Off" });
      await card.saveAndRerender();
      await card.waitUntilReady();
      await expect(card.captionStyleLabel).toHaveText("no captions");
      expect((await getClip(request, original.id)).captionStyle).toBe("none");
    });
  });

  test("a word of the captions can be corrected", async ({ home, page, request }) => {
    const project = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.words));
    const original = await renderClip(request, project.id, project.suggestions[0]!.id);
    await home.goto(project.id);
    const card = home.clip(0);
    await card.waitUntilReady();
    await card.openEditor();

    const words = card.root.getByTestId("words-editor");
    const second = words.getByTestId("word").nth(1);
    await expect(second).toBeVisible();
    const heard = (await second.textContent())!;
    await second.click();
    const input = words.getByTestId("word-form").getByRole("textbox");
    await expect(input).toHaveValue(heard);
    await input.fill("corrected words");
    await expect(second).toHaveText("corrected words");
    // Nobody has to like it.
    await words.getByRole("button", { name: "Undo" }).click();
    await expect(second).toHaveText(heard);
    await input.fill("corrected");

    // The preview shows it before anything is saved.
    const [preview] = await Promise.all([
      page.waitForRequest((r) => r.url().endsWith("/preview") && r.method() === "POST"),
      card.root.getByRole("button", { name: "Preview", exact: true }).click(),
    ]);
    expect(preview.postDataJSON().wordFixes).toMatchObject([{ heard, text: "corrected" }]);
    expect((await getClip(request, original.id)).wordFixes).toEqual([]);

    expect((await card.saveAndRerender()).status()).toBe(200);
    await card.waitUntilReady();
    expect((await getClip(request, original.id)).wordFixes).toMatchObject([{ heard, text: "corrected" }]);

    await page.reload();
    await card.waitUntilReady();
    await card.openEditor();
    await expect(words.getByTestId("word").nth(1)).toHaveText("corrected");

    const refused = await request.patch(`/api/clips/${original.id}`, { data: { wordFixes: [{ start: -1 }] } });
    expect(refused.status()).toBe(400);
  });

  test("an end time before the start is rejected without saving", async ({
    home,
    page,
    request,
  }) => {
    const project = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.editingInvalid));
    const original = await renderClip(request, project.id, project.suggestions[0]!.id);

    await home.goto(project.id);
    const card = home.clip(0);
    await card.waitUntilReady();

    const patches: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "PATCH") patches.push(r.url());
    });

    await card.openEditor();
    await card.edit({ start: 20, end: 10 });
    await card.saveButton.click();

    await expect(card.root.getByText("End must come after start.")).toBeVisible();
    await expect(card.saveButton).toBeVisible();
    expect(patches).toEqual([]);

    const stored = await getClip(request, original.id);
    expect(stored).toMatchObject({ start: original.start, end: original.end });
  });
});
