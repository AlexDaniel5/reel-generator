import { test, expect } from "./support/fixtures";
import { analyzeVideo, getProject, renderClip } from "./support/api";
import { VIDEO_IDS, youtubeUrl } from "./support/urls";

test.describe("processing several videos", () => {
  test.setTimeout(180_000);

  test("a second and third video work without starting over", async ({ home, page, request }) => {
    await home.goto();
    const seen: string[] = [];
    for (const id of [VIDEO_IDS.sequenceA, VIDEO_IDS.sequenceB, VIDEO_IDS.sequenceA]) {
      const previous = home.projectIdFromUrl();
      await home.submitUrl(youtubeUrl(id));
      await expect.poll(() => home.projectIdFromUrl()).not.toBe(previous);
      const projectId = home.projectIdFromUrl()!;
      expect(seen).not.toContain(projectId);
      seen.push(projectId);

      // The old results are gone and progress for the new video is showing.
      await expect(home.jobProgress).toBeVisible();
      await expect(home.suggestionsHeading).toBeHidden();

      await home.waitForAnalysis();
      const project = await getProject(request, projectId);
      expect(project.suggestions.length).toBeGreaterThan(0);
      await expect(home.suggestionRows).toHaveCount(project.suggestions.length);
      await expect(page.getByText(`Sample video (${id})`)).toBeVisible();
      await expect(home.jobProgress).toBeHidden();
    }
  });

  test("a late reply about the previous video doesn't replace the new one", async ({
    home, page, request,
  }) => {
    // Leave a clip rendering on the first project so the page is still polling it.
    const first = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.sequenceA));
    await request.post(`/api/projects/${first.id}/clips`, {
      data: { suggestionIds: first.suggestions.map((s) => s.id) },
    });
    let asked = 0;
    let answered = 0;
    await page.route(`**/api/projects/${first.id}`, async (route) => {
      const response = await route.fetch();
      if (asked++ > 0) await new Promise((r) => setTimeout(r, 4000));
      await route.fulfill({ response }).catch(() => {}); // the page may have moved on
      answered++;
    });

    await home.goto(first.id);
    await expect(home.suggestionsHeading).toBeVisible();
    await expect.poll(() => asked).toBeGreaterThan(1); // a slow poll is in flight

    await home.submitUrl(youtubeUrl(VIDEO_IDS.sequenceB));
    await expect(home.jobProgress).toBeVisible(); // the first video's results are gone
    expect(answered).toBeLessThan(asked);
    await expect.poll(() => answered).toBe(asked); // the late reply lands now
    await home.waitForAnalysis();
    await expect(page.getByText(`Sample video (${VIDEO_IDS.sequenceB})`)).toBeVisible();
    await expect(page.getByText(`Sample video (${VIDEO_IDS.sequenceA})`)).toBeHidden();
    await expect(home.clipsHeading).toBeHidden();
  });

  test("a rejected URL leaves the open project alone", async ({ home, page, request }) => {
    const project = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.sequenceA));
    await home.goto(project.id);
    await expect(home.suggestionsHeading).toBeVisible();

    await home.submitUrl("https://vimeo.com/123456");
    await expect(home.errorBanner).toHaveText("Only YouTube URLs are supported right now.");
    await expect(home.suggestionRows).toHaveCount(project.suggestions.length);
    expect(home.projectIdFromUrl()).toBe(project.id);
    await expect(page.getByTestId("job-progress")).toBeHidden();
  });

  test("the video failing doesn't block the next one", async ({ home }) => {
    await home.goto();
    await home.submitUrl(youtubeUrl(VIDEO_IDS.private));
    await expect(home.errorBanner).toBeVisible({ timeout: 30_000 });
    await home.submitUrl(youtubeUrl(VIDEO_IDS.sequenceB));
    await expect(home.errorBanner).toBeHidden();
    await home.waitForAnalysis();
    await expect(home.errorBanner).toBeHidden();
  });

  test("an outage is shown, and the page recovers by itself", async ({ home, page, request }) => {
    const project = await analyzeVideo(request, youtubeUrl(VIDEO_IDS.sequenceB));
    let down = false;
    await page.route(`**/api/projects/${project.id}`, (route) =>
      down ? route.abort() : route.continue(),
    );
    await home.goto(project.id);
    await expect(home.suggestionsHeading).toBeVisible();
    await renderClip(request, project.id, project.suggestions[0]!.id); // finished already…
    await page.reload();
    await home.clip(0).waitUntilReady();

    // …so start another through the page, then lose the connection.
    await home.suggestion(1).generateButton.click();
    await expect(home.clipCards).toHaveCount(2);
    down = true;
    await expect(home.errorBanner).toHaveText(/Lost contact with the server/, { timeout: 15_000 });
    down = false;
    await home.clip(1).waitUntilReady();
    await expect(home.errorBanner).toBeHidden();
  });

  test("a link to a deleted project falls back to an empty page", async ({ home, page }) => {
    await home.goto("no-such-project");
    await expect(page).not.toHaveURL(/project=/);
    await expect(home.urlInput).toBeEditable();
    await expect(home.errorBanner).toBeHidden();
  });
});
