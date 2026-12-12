import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "factory-preview",
  description: "Register and read sample mail with external network access blocked.",
  trace: false,
  async run({ page, baseUrl, step, uniqueEmail }) {
    if (!["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname))
      throw new Error("Factory preview walkthrough requires a local target.");
    const external: string[] = [];
    await page.context().route(
      (url) => url.origin !== new URL(baseUrl).origin,
      (route) => {
        external.push(new URL(route.request().url()).origin);
        return route.abort();
      },
    );
    await step("signup works without an external security widget", async () => {
      // Rehearse the self-hosted link with the ordinary form and local email.
      await page.goto("/sign-up?owner=1");
      await expect(page.getByRole("heading", { name: "Set up your mailbox" })).toBeVisible();
      await page.getByLabel("Name", { exact: true }).fill("Factory Preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("factory"));
      await page.getByLabel("Password", { exact: true }).fill("preview-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/);
      await expect(page.getByRole("button", { name: "Explore sample mail" })).toBeVisible();
      expect(external).toEqual([]);
    });
    await step("sample mail opens and the account survives a page reload", async () => {
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await page.getByRole("button", { name: "Read A little space to think" }).click();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      expect(external).toEqual([]);
    });
  },
});
