import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "workspace-ai",
  description:
    "An owner sees that AI for mail is on by default, turns it off from Categories, finds it still off after a reload and turns it back on (ADR 0176).",
  async run({ page, step, uniqueEmail }) {
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && new URL(request.url()).pathname === "/api/workspace-ai")
        writes.push(request.postData()!);
    });
    const card = page.getByRole("region", { name: "AI for mail" });

    await step("a new owner finds AI for mail on in Categories", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name").fill("Ada Owner");
      await page.getByLabel("Email").fill(uniqueEmail("ai-owner"));
      await page.getByLabel("Password").fill("workspace-ai-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/);
      await page.goto("/app?view=categories");
      await expect(card.getByRole("heading", { name: "AI for mail is on" })).toBeVisible();
      await expect(card).toContainText("Message text goes to Cloudflare Workers AI");
    });

    await step("turning it off explains what stops and survives a reload", async () => {
      await card.getByRole("button", { name: "Turn off" }).click();
      await expect(card.getByRole("heading", { name: "AI for mail is off" })).toBeVisible();
      await expect(card).toContainText("No message text goes to AI.");
      await page.reload();
      await expect(card.getByRole("heading", { name: "AI for mail is off" })).toBeVisible();
      expect(writes.map((body) => JSON.parse(body).mailAi)).toEqual([false]);
    });

    await step("turning it back on applies again", async () => {
      await card.getByRole("button", { name: "Turn on" }).click();
      await expect(card.getByRole("heading", { name: "AI for mail is on" })).toBeVisible();
      expect(writes.map((body) => JSON.parse(body).mailAi)).toEqual([false, true]);
    });
  },
});
