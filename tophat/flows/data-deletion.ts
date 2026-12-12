import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "data-deletion",
  description:
    "Trash two sample messages, see the 30-day retention and storage warnings, delete one forever, dismiss the Empty trash dialog by clicking outside it (the page behind stays locked while it is open), then empty the rest of Trash. Account deletion is hidden for a single owner (ADR 0254) and runs in tophat/hidden/account-deletion.ts.",
  async run({ page, step, uniqueEmail, note }) {
    const email = uniqueEmail("data-deletion"),
      password = "deletion-preview-1234";
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    const trash = async (subject: string) => {
      const row = page.getByRole("button", { name: `Read ${subject}`, exact: true });
      const id = (await row.getAttribute("id"))!.replace(/^message-/, "");
      await row.click();
      const moved = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === `/api/mail/${id}` &&
          response.request().postDataJSON()?.folder === "trash",
      );
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      expect((await moved).status()).toBe(200);
      await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
      await expect(row).toHaveCount(0);
    };
    await step("a new account moves two sample messages to Trash", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Deletion preview");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await trash("A little space to think");
      await trash("Coffee next Thursday?");
      await nav("Trash");
      await expect(page.getByText("2 results", { exact: true })).toBeAttached();
      await expect(page.getByText(/deleted forever after/)).toHaveCount(0);
    });
    await step("a nearly full and a full workspace explain the storage limit", async () => {
      // Usage is real server state; this step substitutes only the reading.
      const quotaBytes = 15 * 1024 ** 3;
      let usedBytes = Math.ceil(quotaBytes * 0.95);
      await page.route("**/api/storage", (route) =>
        route.fulfill({ json: { usedBytes, quotaBytes } }),
      );
      await page.getByRole("button", { name: "Refresh messages" }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "Storage is 95% full: 14.3 GB of 15 GB." }),
      ).toBeVisible();
      usedBytes = quotaBytes;
      await page.getByRole("button", { name: "Refresh messages" }).click();
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Storage is full (15 GB). New mail is returned to senders" }),
      ).toBeVisible();
      await page.unroute("**/api/storage");
      await page.getByRole("button", { name: "Refresh messages" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Storage is" })).toHaveCount(0);
    });
    await step("Delete forever asks first, then removes one message", async () => {
      await page.getByRole("button", { name: "Read A little space to think", exact: true }).click();
      await expect(page.getByRole("button", { name: "Move message to trash" })).toHaveCount(0);
      await page.getByRole("button", { name: "Delete forever", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Delete this message forever?" });
      await expect(dialog).toContainText("will be gone for good.");
      await dialog.getByRole("button", { name: "Keep message", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "Delete forever", exact: true }).click();
      await dialog.getByRole("button", { name: "Delete forever", exact: true }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "Message deleted forever." }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Read A little space to think", exact: true }),
      ).toHaveCount(0);
    });
    await step("Empty trash removes the remaining message and reports the count", async () => {
      if (await page.getByRole("button", { name: "Back to inbox" }).isVisible())
        await page.getByRole("button", { name: "Back to inbox" }).click();
      await page.getByRole("button", { name: "Empty trash", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Empty trash?" });
      await expect(dialog).toBeVisible();
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe(
        "hidden",
      );
      await page.mouse.click(4, 4);
      await expect(dialog).toHaveCount(0);
      expect(
        await page.evaluate(() => getComputedStyle(document.documentElement).overflow),
      ).not.toBe("hidden");
      await page.getByRole("button", { name: "Empty trash", exact: true }).click();
      // Hold the request so the busy state is visible: the spinner sits on the button itself.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(
        "**/api/mail/trash/empty",
        async (route) => {
          await held;
          await route.continue();
        },
        { times: 1 },
      );
      await dialog.getByRole("button", { name: "Empty trash", exact: true }).click();
      const busy = dialog.getByRole("button", { name: "Deleting…", exact: true });
      await expect(busy).toHaveAttribute("aria-busy", "true");
      await expect(dialog.getByRole("status")).toHaveCount(0);
      release();
      await expect(
        page.getByRole("status").filter({ hasText: "1 message deleted forever." }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Empty trash", exact: true })).toHaveCount(0);
      await nav("Inbox");
      await expect(
        page.getByRole("button", { name: "Read Coffee next Thursday?", exact: true }),
      ).toHaveCount(0);
    });
    note("Local disposable account. R2 deletion and backups are not observed here.");
  },
});
