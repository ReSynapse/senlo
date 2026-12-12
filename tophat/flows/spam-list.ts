import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "spam-list",
  description: "Mark mail as not spam from the Spam list, without opening each message.",
  async run({ page, step, uniqueEmail }) {
    const row = (subject: string) =>
      page.getByRole("button", { name: `Read ${subject}`, exact: true });
    const check = (subject: string) =>
      page.getByRole("checkbox", { name: `Select ${subject}`, exact: true });
    const bar = page.getByRole("toolbar", { name: "Selected conversations", exact: true });
    const folder = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page
        .getByRole("navigation", { name: "Mail folders", exact: true })
        .getByRole("button", { name, exact: true })
        .click();
    };

    await step("a message marked as spam leaves the Inbox", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Spam Reviewer");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("spam-list"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await row("Coffee next Thursday?").click();
      // Wide screens show the flame in the toolbar; phones keep it in More actions.
      const flame = page.getByRole("button", { name: "Mark as spam", exact: true });
      if (!(await flame.isVisible())) {
        await page.getByRole("button", { name: "More actions", exact: true }).click();
      }
      await page
        .locator(".reader-toolbar, .action-menu-panel:popover-open")
        .getByRole("button", { name: "Mark as spam", exact: true })
        .click();
      await expect(page.getByText("moved to Spam", { exact: false }).first()).toBeVisible();
      await folder("Inbox");
      await expect(row("Coffee next Thursday?")).toHaveCount(0);
    });

    await step("Not spam on the Spam list returns the checked message to the Inbox", async () => {
      await folder("Spam");
      await expect(row("Coffee next Thursday?")).toBeVisible();
      await check("Coffee next Thursday?").click();
      await expect(bar).toContainText("1 selected");
      await bar.getByRole("button", { name: "Not spam", exact: true }).click();
      await expect(bar).toHaveCount(0);
      await expect(row("Coffee next Thursday?")).toHaveCount(0);
      await folder("Inbox");
      await expect(row("Coffee next Thursday?")).toBeVisible();
    });
  },
});
