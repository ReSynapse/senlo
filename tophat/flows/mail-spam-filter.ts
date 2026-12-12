import { expect } from "@playwright/test";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-spam-filter",
  description:
    "Automatic spam filtering moves a synthetic model-flagged arrival to Spam with a calm Not spam action, and remembers corrections only for a Cloudflare-verified sender.",
  async run({ page, step, uniqueEmail, note }) {
    let mailboxId = "",
      flaggedId = "",
      verifiedId = "",
      blockedId = "";
    async function owned(id: string): Promise<Mail> {
      const response = await page.request.get(`/api/mail/${id}`);
      expect(response.status()).toBe(200);
      return (await response.json()).message;
    }
    async function arrive(spam: "model" | "verified") {
      const response = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held", spam },
      });
      expect(response.status()).toBe(200);
      return createForwardingPreview.response.parse(await response.json()).mailId;
    }
    const moved = () => page.locator(".spam-moved");
    async function openMessage(id: string, subject: string) {
      await page.goto(`/app?mail=${encodeURIComponent(id)}`);
      await expect(page.getByRole("heading", { name: subject, exact: true })).toBeVisible();
    }

    await step("a model-flagged arrival rests in Spam with one quiet line", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Spam filter preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("spam-filter"));
      await page.getByLabel("Password", { exact: true }).fill("spam-filter-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      flaggedId = await arrive("model");
      const message = await owned(flaggedId);
      expect(message.folder).toBe("spam");
      expect(message.spamVerdict).toBe("spam");
      expect(message.spamSource).toBe("automatic");
      await openMessage(flaggedId, "Synthetic prize notice");
      await expect(moved()).toContainText("Moved to Spam automatically.");
      note("The rehearsal's model answer is a fixed synthetic fixture, not Workers AI.");
    });

    await step(
      "Not spam returns it to Inbox without remembering an unverified sender",
      async () => {
        await moved().getByRole("button", { name: "Not spam", exact: true }).click();
        await expect(
          page.getByText("Message marked as not spam and moved to Inbox."),
        ).toBeVisible();
        await expect(moved()).toHaveCount(0);
        const message = await owned(flaggedId);
        expect(message.folder).toBe("inbox");
        expect(message.spamSource).toBe("manual");
      },
    );

    await step("marking a verified sender's mail as spam remembers that sender", async () => {
      verifiedId = await arrive("verified");
      expect((await owned(verifiedId)).folder).toBe("inbox");
      await openMessage(verifiedId, "Verified sender rehearsal");
      await expect(moved()).toHaveCount(0);
      await page
        .locator(".reader-toolbar")
        .getByRole("button", { name: "Mark as spam", exact: true })
        .click();
      await expect(
        page.getByText("Moved to Spam. Later mail from this sender will go to Spam too."),
      ).toBeVisible();
      expect((await owned(verifiedId)).spamSource).toBe("manual");
    });

    await step("the sender's next message goes straight to Spam", async () => {
      blockedId = await arrive("verified");
      const message = await owned(blockedId);
      expect(message.folder).toBe("spam");
      expect(message.spamSource).toBe("automatic");
      await openMessage(blockedId, "Verified sender rehearsal");
      await expect(moved()).toContainText("Moved to Spam automatically.");
    });

    await step("Not spam on that copy keeps the sender's later mail in Inbox", async () => {
      await moved().getByRole("button", { name: "Not spam", exact: true }).click();
      await expect(
        page.getByText("Moved to Inbox. Later mail from this sender will stay in Inbox."),
      ).toBeVisible();
      expect((await owned(blockedId)).folder).toBe("inbox");
      const later = await arrive("verified");
      const message = await owned(later);
      expect(message.folder).toBe("inbox");
      expect(message.spamVerdict).toBe("unknown");
    });
  },
});
