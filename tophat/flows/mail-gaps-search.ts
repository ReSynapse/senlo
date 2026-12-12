import { expect } from "@playwright/test";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "mail-gaps-search",
  description:
    "Narrow a search with from:, is:, subject:, has: and date operators while only the free text is highlighted, then block a verified sender from the reader and unblock them in Mail settings.",
  async run({ page, step, uniqueEmail, note }) {
    const search = page.getByRole("searchbox", { name: "Search mail" });
    const rows = page.locator(".message-rows .message-row");
    const verifiedSubject = "Verified sender rehearsal";
    let mailboxId = "",
      verifiedId = "";
    async function owned(id: string): Promise<Mail> {
      const response = await page.request.get(`/api/mail/${id}`);
      expect(response.status()).toBe(200);
      return (await response.json()).message;
    }
    async function arrive() {
      const response = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held", spam: "verified" },
      });
      expect(response.status()).toBe(200);
      return createForwardingPreview.response.parse(await response.json()).mailId;
    }
    async function searchFor(text: string, results: number) {
      await search.fill(text);
      await expect(
        page.getByText(`${results} ${results === 1 ? "result" : "results"}`, { exact: true }),
      ).toBeVisible();
      await expect(rows).toHaveCount(results);
    }

    await step("sample mail and one verified arrival with a file are ready to search", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Search Operators");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("gap-search"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(page.getByText("7 results", { exact: true })).toBeAttached();
      mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      verifiedId = await arrive();
      expect((await owned(verifiedId)).folder).toBe("inbox");
      await page.reload();
      await expect(page.getByText("8 results", { exact: true })).toBeAttached();
      note("The verified arrival is the local synthetic fixture with one attached file.");
    });

    await step(
      "from: with a quoted name narrows the list and highlights only the free text",
      async () => {
        await searchFor('from:"Nina Patel" space', 1);
        await expect(
          page.getByRole("button", { name: "Read A little space to think", exact: true }),
        ).toBeVisible();
        const marks = rows.first().locator("mark");
        await expect(marks.first()).toHaveText(/^space$/i);
        for (const text of await marks.allTextContents()) expect(text.toLowerCase()).toBe("space");
      },
    );

    await step("is:, subject:, has: and date operators combine as filters", async () => {
      // Two unread samples plus the new arrival.
      await searchFor("is:unread", 3);
      await expect(rows.locator("mark")).toHaveCount(0);
      await searchFor("subject:invoice", 1);
      await expect(
        page.getByRole("button", { name: "Read Invoice INV-1042 for October", exact: true }),
      ).toBeVisible();
      await searchFor("has:attachment", 1);
      await expect(
        page.getByRole("button", { name: `Read ${verifiedSubject}`, exact: true }),
      ).toBeVisible();
      await searchFor("after:2020-01-01 is:unread from:julian", 1);
      await search.fill("before:2020-01-01");
      await expect(page.getByRole("heading", { name: "No matching conversations" })).toBeVisible();
    });

    await step("the search icon lists the operators on hover", async () => {
      await page.getByRole("button", { name: "Clear search", exact: true }).click();
      await expect(page.getByText("8 results", { exact: true })).toBeAttached();
      const help = page.locator(".search-help");
      expect(await help.getAttribute("data-tip")).toContain("has:attachment");
      await expect(page.locator("#mail-search-tips")).toContainText("from:nina");
      if (await page.evaluate(() => matchMedia("(hover: hover)").matches)) {
        await help.hover();
        await expect
          .poll(() => help.evaluate((el) => getComputedStyle(el, "::after").opacity))
          .toBe("1");
      } else note("Touch screens have no hover; the operators stay available to screen readers.");
    });

    const blockDialog = page.getByRole("dialog", { name: "Block sender?" });
    await step("Block sender in More actions asks first and names the address", async () => {
      await page.goto(`/app?mail=${encodeURIComponent(verifiedId)}`);
      await expect(page.getByRole("heading", { name: verifiedSubject, exact: true })).toBeVisible();
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page
        .locator(".action-menu-panel:popover-open")
        .getByRole("button", { name: "Block sender", exact: true })
        .click();
      await expect(blockDialog).toContainText("sender@incoming.example.test");
      await expect(blockDialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    });

    await step("Block moves the message to Spam and remembers the sender", async () => {
      await blockDialog.getByRole("button", { name: "Block", exact: true }).click();
      await expect(blockDialog).toHaveCount(0);
      await expect(page.getByText("Sender blocked. This message moved to Spam.")).toBeVisible();
      const message = await owned(verifiedId);
      expect(message.folder).toBe("spam");
      expect(message.spamSource).toBe("manual");
    });

    await step("Mail settings lists the blocked sender and Unblock lifts it", async () => {
      await openSetting(page, "Mail settings");
      await expect(page.getByRole("heading", { name: "Mail settings", exact: true })).toBeVisible();
      const section = page.getByRole("region", { name: "Blocked senders" });
      await expect(section).toContainText("sender@incoming.example.test");
      await section.scrollIntoViewIfNeeded();
      await section
        .getByRole("button", { name: "Unblock sender@incoming.example.test", exact: true })
        .click();
      await expect(page.getByText("Unblocked sender@incoming.example.test.")).toBeVisible();
      await expect(section).toContainText("No one is blocked.");
      // With the block gone, the sender's next message stays in Inbox.
      const later = await arrive();
      expect((await owned(later)).folder).toBe("inbox");
    });
  },
});
