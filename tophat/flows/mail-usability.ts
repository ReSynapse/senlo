import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-usability",
  description:
    "Find and clear scoped mail searches, understand empty folders, return to cached folders, and read with keyboard and phone controls.",
  async run({ page, step, uniqueEmail }) {
    const search = page.getByRole("searchbox", { name: "Search mail" });
    const nina = page.getByRole("button", {
      name: "Read A little space to think",
      exact: true,
      includeHidden: true,
    });
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      const phone = await toggle.isVisible();
      if (phone) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
      if (phone)
        await expect(page.getByRole("dialog", { name: "Mailbox navigation" })).toHaveCount(0);
    };
    const fits = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    };
    await step("inbox search and message states are readable", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Mail Reader");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("mail-ux"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/);
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(nina).toBeVisible();
      await expect(nina).toHaveAccessibleDescription("Unread");
      await expect(search).toHaveAccessibleDescription("Searching in Inbox");
      await expect(page.getByText("7 results", { exact: true })).toBeAttached();
      // At rest the list goes straight from search to people; scope and count wait for a query.
      await expect(page.locator("#mail-search-scope")).toHaveClass(/sr-only/);
      const firstRow = page.locator(".message-row").first();
      expect((await firstRow.boundingBox())!.y - (await search.boundingBox())!.y).toBeLessThan(80);
      await expect(firstRow.locator(".message-row-foot:visible")).toHaveCount(1);
      await fits();
    });
    await step("search stays available while conversations scroll", async () => {
      const before = (await search.boundingBox())!.y;
      await page.getByRole("region", { name: "Messages", exact: true }).evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      expect((await search.boundingBox())!.y).toBeCloseTo(before, 0);
      await expect(search).toBeVisible();
      await page.getByRole("region", { name: "Messages", exact: true }).evaluate((el) => {
        el.scrollTop = 0;
      });
    });
    await step("search finds an address and clear restores focus and mail", async () => {
      await search.fill("nina@example.test");
      await expect(page.getByText("1 result", { exact: true })).toBeVisible();
      await expect(page.getByText("in Inbox", { exact: true })).toBeVisible();
      await expect(nina).toBeVisible();
      const clear = page.getByRole("button", { name: "Clear search", exact: true });
      if (await page.getByRole("button", { name: "Toggle navigation" }).isVisible()) {
        const target = (await clear.boundingBox())!;
        expect(target.width).toBeGreaterThanOrEqual(44);
        expect(target.height).toBeGreaterThanOrEqual(44);
        expect(
          await search.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
        ).toBeGreaterThanOrEqual(16);
      }
      await clear.click();
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("");
      await expect(page.getByText("7 results", { exact: true })).toBeAttached();
    });
    await step("no matches explains recovery without offering sample creation", async () => {
      await search.fill("nothing-matches-this-phrase");
      await expect(page.getByRole("heading", { name: "No matching conversations" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Explore sample mail" })).toHaveCount(0);
    });
    await step("empty search recovery returns to conversations", async () => {
      // The field's own clear button is the one way back; the empty state does not repeat it.
      await page.getByRole("button", { name: "Clear search", exact: true }).click();
      await expect(search).toBeFocused();
      await expect(nina).toBeVisible();
    });
    await step("empty drafts offers a working next step", async () => {
      await nav("Drafts");
      await expect(page.getByRole("heading", { name: "No drafts" })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Drafts", exact: true, includeHidden: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("button", { name: "Explore sample mail" })).toHaveCount(0);
      await page.getByRole("button", { name: "Write a message" }).click();
      await expect(page.getByRole("region", { name: "New message", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Close editor", exact: true }).click();
    });
    await step("category search states the folder and category boundary", async () => {
      await nav("People");
      await expect(search).toHaveAccessibleDescription("Searching in Inbox · People");
      await search.fill("nina@example.test");
      await expect(page.getByText("1 result", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Clear search", exact: true }).click();
      await fits();
    });
    await step("inbox unread count stays exact across folders and reading", async () => {
      await nav("Inbox");
      const count = page.locator("#inbox-unread");
      const unread = async () => Number((await count.textContent())?.replace(/\D/g, "") || 0);
      await expect(count).toBeAttached();
      const before = await unread();
      expect(before).toBeGreaterThan(0);
      await nav("Sent");
      await expect(page.getByRole("heading", { name: "Sent", exact: true })).toBeVisible();
      await expect(count).toHaveText(`${before} unread`);
      await nav("Inbox");
      await nina.click();
      await expect.poll(unread).toBeLessThan(before);
      await expect(nina).toHaveAccessibleDescription("Read");
      const back = page.getByRole("button", { name: "Back to inbox" });
      if (await back.isVisible()) await back.click();
      else await page.keyboard.press("Escape");
    });
    await step("a revisited folder shows its cached rows while the server read waits", async () => {
      await nav("Sent");
      await expect(page.getByRole("heading", { name: "Sent", exact: true })).toBeVisible();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const inbox = (url: URL) =>
        url.pathname === "/api/mail" && url.searchParams.get("folder") === "inbox";
      await page.route(inbox, async (route) => {
        await held;
        await route.continue();
      });
      try {
        await nav("Inbox");
        await expect(nina).toBeVisible();
        await expect(page.getByText("7 results", { exact: true })).toBeAttached();
      } finally {
        release();
        await page.unroute(inbox);
      }
    });
    await step("reader selection and return preserve keyboard focus", async () => {
      await nav("Inbox");
      // A closing phone drawer hands focus back to its button; move focus only after that.
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await expect(toggle).toBeFocused();
      await expect(page.getByText("7 results", { exact: true })).toBeAttached();
      await expect(nina).toBeVisible();
      await nina.focus();
      await page.keyboard.press("Control+c");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await expect(nina).toHaveAttribute("aria-pressed", "true");
      const avatar = page.getByRole("region", { name: "Message reader" }).locator(".sender-avatar");
      expect(await avatar.evaluate((el) => getComputedStyle(el).display)).toBe("grid");
      const back = page.getByRole("button", { name: "Back to inbox" });
      if (await back.isVisible()) {
        await expect(back).toBeFocused();
        for (const name of ["Back to inbox", "Move message to trash", "Star message"]) {
          const target = (await page.getByRole("button", { name, exact: true }).boundingBox())!;
          expect(target.width).toBeGreaterThanOrEqual(44);
          expect(target.height).toBeGreaterThanOrEqual(44);
        }
        await back.click();
      } else await page.keyboard.press("Escape");
      await expect(nina).toBeFocused();
      await fits();
    });
    await step("reader allows category corrections without categorisation controls", async () => {
      await nina.click();
      const reader = page.getByRole("region", { name: "Message reader" });
      const category = reader.getByRole("combobox", { name: "Message category", exact: true });
      await expect(category).toBeVisible();
      await expect(category.locator("option:checked")).toHaveText("People");
      await expect(reader.getByRole("combobox", { name: "Classification model" })).toHaveCount(0);
      await expect(reader.getByRole("button", { name: "Classify", exact: true })).toHaveCount(0);
      await expect(reader).not.toContainText(/AI classification|Categorize with|clef|\d+%/i);
      await category.selectOption({ label: "Work" });
      await expect(category.locator("option:checked")).toHaveText("Work");
      // The address keeps the open message, so the reload reopens it (lib/reader-url.ts).
      await page.reload();
      await expect(category.locator("option:checked")).toHaveText("Work");
      await category.selectOption({ label: "People" });
      await expect(category.locator("option:checked")).toHaveText("People");
      const back = page.getByRole("button", { name: "Back to inbox" });
      if (await back.isVisible()) await back.click();
      else await page.keyboard.press("Escape");
    });
    await step("starred only filters the current folder instead of a separate tab", async () => {
      expect(
        await page
          .locator('nav[aria-label="Mail folders"] button')
          .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))),
      ).toEqual(["Inbox", "Sent", "Scheduled", "Drafts", "Spam", "Trash"]);
      const rows = page.locator(".message-rows .message-row");
      const leave = async () => {
        const back = page.getByRole("button", { name: "Back to inbox" });
        if (await back.isVisible()) await back.click();
        else await page.keyboard.press("Escape");
      };
      await nina.click();
      await page.getByRole("button", { name: "Star message", exact: true }).click();
      await expect(page.getByRole("button", { name: "Unstar message", exact: true })).toBeVisible();
      await leave();
      const starredOnly = page.getByRole("button", { name: "Starred only", exact: true });
      await starredOnly.click();
      await expect(starredOnly).toHaveAttribute("aria-pressed", "true");
      await expect(rows).toHaveCount(1);
      await expect(nina).toBeVisible();
      await nina.click();
      await page.getByRole("button", { name: "Unstar message", exact: true }).click();
      await expect(page.getByRole("button", { name: "Star message", exact: true })).toBeVisible();
      await leave();
      await expect(
        page.getByRole("heading", { name: "No starred messages in Inbox", exact: true }),
      ).toBeVisible();
      await fits();
      await starredOnly.click();
      await expect(starredOnly).toHaveAttribute("aria-pressed", "false");
      await expect(page.getByText("7 results", { exact: true })).toBeAttached();
    });
    await step("dark reader keeps clear text and usable actions", async () => {
      await nina.click();
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await fits();
    });
    await step("long category names wrap within the search header", async () => {
      await page.emulateMedia({ colorScheme: "light" });
      await nav("Manage categories");
      await expect(
        page.getByText("New mail is sorted by these descriptions", { exact: false }),
      ).toBeVisible();
      await expect(page.getByText(/Clef|AI classification/i)).toHaveCount(0);
      const name = "CustomerConversationsAcrossAllProjects";
      await page.getByLabel("Category name").fill(name);
      await page.getByLabel("What belongs here?").fill("Customer conversations to review.");
      await page.getByRole("button", { name: "Add category", exact: true }).click();
      await expect(
        page.getByText("Customer conversations to review.", { exact: true }),
      ).toBeVisible();
      await nav(name);
      await expect(
        page.getByRole("heading", { name: `No conversations in ${name}`, exact: true }),
      ).toBeVisible();
      await expect(search).toHaveAccessibleDescription(`Searching in Inbox · ${name}`);
      expect(
        await page
          .getByRole("region", { name: "Messages", exact: true })
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await fits();
    });
    if (!(await page.getByRole("button", { name: "Toggle navigation" }).isVisible())) {
      await step("intermediate screen keeps the list and reader usable", async () => {
        await page.setViewportSize({ width: 900, height: 900 });
        await nav("Inbox");
        await nina.click();
        await expect(
          page.getByRole("heading", { name: "A little space to think", exact: true }),
        ).toBeVisible();
        await fits();
      });
    }
  },
});
