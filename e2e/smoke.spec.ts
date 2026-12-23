import { test, expect } from "@playwright/test";
import { HomePage } from "./pages/HomePage";

test("app shell loads with the URL form ready", async ({ page }) => {
  await new HomePage(page).goto();
  await expect(page).toHaveTitle(/Reels Generator/);
  await expect(page.getByRole("textbox", { name: "YouTube URL" })).toBeEditable();
  await expect(page.getByRole("button", { name: "Analyze Video" })).toBeDisabled();
});
