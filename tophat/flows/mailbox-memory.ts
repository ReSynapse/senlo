import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";

const NINA = "Read A little space to think";

export default defineFlow({
  name: "mailbox-memory",
  description:
    "A reload keeps the open folder, drafts name their recipient, single-key shortcuts can be turned off, and the phone menu shares the title row.",
  async run({ page, step, uniqueEmail }) {
    const phone = () => page.viewportSize()!.width <= 760;
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      await page.locator("#mail-navigation").waitFor({ state: "attached" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    const heading = (name: string) =>
      page.getByRole("region", { name: "Messages" }).getByRole("heading", { name, exact: true });

    await step("a mailbox opens with sample conversations", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Memory Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("mailbox-memory"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(page.getByRole("button", { name: NINA })).toBeVisible({ timeout: 60_000 });
    });

    await step("the phone menu shares the title row instead of an empty bar", async () => {
      if (!phone()) return;
      const menu = (await page.getByRole("button", { name: "Toggle navigation" }).boundingBox())!;
      const title = (await heading("Inbox").boundingBox())!;
      // The button sits beside the title, overlapping it vertically, not above it.
      expect(menu.y).toBeLessThan(title.y + title.height);
      expect(menu.y + menu.height).toBeGreaterThan(title.y);
      expect(menu.x + menu.width).toBeLessThanOrEqual(title.x);
      // An open message keeps the menu in its toolbar row, just left of Back.
      await page.getByRole("button", { name: NINA }).click();
      const back = (await page.getByRole("button", { name: "Back to inbox" }).boundingBox())!;
      const open = (await page.getByRole("button", { name: "Toggle navigation" }).boundingBox())!;
      expect(open.x + open.width).toBeLessThanOrEqual(back.x + 1);
      expect(Math.abs(open.y + open.height / 2 - (back.y + back.height / 2))).toBeLessThan(6);
      await page.getByRole("button", { name: "Back to inbox" }).click();
    });

    await step("a reload keeps the open folder", async () => {
      await nav("Trash");
      await expect(heading("Trash")).toBeVisible();
      await expect(page).toHaveURL(/[?&]folder=trash\b/);
      await page.reload();
      await expect(heading("Trash")).toBeVisible();
      await nav("Inbox");
      await expect(heading("Inbox")).toBeVisible();
      await expect(page).not.toHaveURL(/folder=/);
    });

    await step("a draft row names who it goes to", async () => {
      await nav("Compose");
      await page.getByLabel("To", { exact: true }).fill("Nina Patel <nina@example.test>");
      await page.getByLabel("Subject", { exact: true }).fill("Plans for Friday");
      await page.getByLabel("Message", { exact: true }).fill("Coffee at ten?");
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(page.locator(".save-state")).toContainText(/saved/i);
      await page.keyboard.press("Escape");
      await nav("Drafts");
      const row = page.getByRole("button", { name: "Read Plans for Friday" });
      await expect(row).toContainText("To Nina Patel");
      await expect(row).not.toContainText("Memory Tester");
      await nav("Inbox");
    });

    await step("single-key shortcuts can be turned off in Settings", async () => {
      if (phone()) return; // Phones have no keyboard shortcuts to switch.
      const toggle = page.getByRole("switch", { name: "Keyboard shortcuts" });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(toggle).toBeChecked();
      await toggle.uncheck();
      await page.keyboard.press("Escape");
      await expect(page.locator(".mail-search .key-hint")).toHaveCount(0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press("c");
      await expect(page.getByRole("region", { name: "New message", exact: true })).toHaveCount(0);
      await page.reload();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(toggle).not.toBeChecked();
      await toggle.check();
      await page.keyboard.press("Escape");
      // The key hint comes back once shortcuts are on again; pressing before that is ignored.
      await expect(page.locator(".mail-search .key-hint")).not.toHaveCount(0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press("c");
      await expect(page.getByRole("region", { name: "New message", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
    });
  },
});
