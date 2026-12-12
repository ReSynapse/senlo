import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-actions",
  description: "Forward a message, undo moving one to Trash, and discard a draft from the editor.",
  async run({ page, step, uniqueEmail }) {
    const row = (subject: string) =>
      page.getByRole("button", { name: `Read ${subject}`, exact: true });
    const toast = page.locator(".mail-toast");
    const nav = async (name: string) => {
      await page.locator("#mail-navigation").waitFor({ state: "attached" });
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const forward = async () => {
      const direct = page.getByRole("button", { name: "Forward", exact: true });
      if (await direct.isVisible()) return direct.click();
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page
        .locator(".action-menu-panel:popover-open")
        .getByRole("button", { name: "Forward", exact: true })
        .click();
    };

    await step("forward opens a new message with the original below a header", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Forward Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("actions"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await row("A little space to think").click();
      await forward();
      await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(
        "Fwd: A little space to think",
      );
      await expect(page.getByLabel("To", { exact: true })).toBeFocused();
      const text = await page
        .getByLabel("Message", { exact: true })
        .evaluate((element) => (element as unknown as { value: string }).value);
      expect(text).toContain("---------- Forwarded message ---------");
      expect(text).toContain("From: Nina Patel <nina@example.test>");
      expect(text).toContain("Could we find half an hour next week?");
    });

    await step(
      "an open draft goes to Trash from its header; Discard drops an unsaved message",
      async () => {
        await page.getByLabel("To", { exact: true }).fill("friend@example.test");
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        await expect(toast).toContainText("Draft saved.");
        await nav("Drafts");
        await row("Fwd: A little space to think").click();
        await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(
          "Fwd: A little space to think",
        );
        await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
        await expect(toast).toContainText(/Moved .*to Trash\./);
        await expect(row("Fwd: A little space to think")).toHaveCount(0);
        await nav("Trash");
        await expect(row("Fwd: A little space to think")).toBeVisible();
        await nav("Compose");
        await page.getByLabel("Subject", { exact: true }).fill("Never mind");
        await page.getByRole("button", { name: "Discard draft", exact: true }).click();
        await expect(page.getByLabel("Subject", { exact: true })).toHaveCount(0);
        await nav("Drafts");
        await expect(row("Never mind")).toHaveCount(0);
      },
    );

    await step("Undo in the toast puts a trashed message back", async () => {
      await nav("Inbox");
      await row("Coffee next Thursday?").click();
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await expect(row("Coffee next Thursday?")).toHaveCount(0);
      await expect(toast).toContainText(/Moved .*to Trash\./);
      await toast.getByRole("button", { name: "Undo", exact: true }).click();
      await expect(row("Coffee next Thursday?")).toBeVisible();
      await expect(toast).toContainText("Message restored.");
    });
  },
});
