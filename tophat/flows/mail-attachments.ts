import {
  EMAIL_ATTACHMENT_LIMIT,
  MAX_ATTACHMENT_BYTES,
} from "../../src/core/contracts/attachments.ts";
import { readFile } from "node:fs/promises";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";
import { uncovered } from "../lib/reader-layout.ts";
import { mailShell } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "mail-attachments",
  description:
    "Save a partial draft, attach and download exact bytes, remove a file, recover a failed list, retry a lost upload once, reload, deliver preserved files to the captured outbox, fold them in the reader until opened and keep them visible above the open reply, then, with Drive shown, save one to Drive and attach it to a new draft from Drive; while Drive is hidden neither action appears.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/mail\/[^/]+\/attachments(?:\/content)?$/ }],
    console: [/status of 503.*\/api\/mail\/[^/]+\/attachments/],
  },
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("attachments"),
      recipient = uniqueEmail("files-recipient");
    const bytes = Buffer.from([0, 1, 254, 255, 10]);
    const attachmentRequests = /\/api\/mail\/[^/]+\/attachments(?:\/content)?$/;
    const nav = async (name: string) => {
      await expect(mailShell(page)).toBeVisible({ timeout: 15000 });
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    await step("a partial draft can be saved without closing the file workflow", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Attachment Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/);
      await nav("Compose");
      // Compose focuses To on its next frame; type only once it has settled.
      await expect(page.getByLabel("To", { exact: true })).toBeFocused();
      await page.getByLabel("Subject", { exact: true }).fill("A proposal with files");
      await page.getByRole("button", { name: "Attach files", exact: true }).click();
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).toBeVisible();
      await expect(page.getByLabel("Attach a file", { exact: true })).toBeEnabled();
    });
    await step("an attached binary file downloads with the exact name and bytes", async () => {
      await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
        name: "proposal.bin",
        mimeType: "application/octet-stream",
        buffer: bytes,
      });
      const button = page.getByRole("button", { name: "Download proposal.bin", exact: true });
      await expect(button).toBeEnabled();
      const download = page.waitForEvent("download");
      await button.click();
      const result = await download;
      expect(result.suggestedFilename()).toBe("proposal.bin");
      expect(await readFile((await result.path())!)).toEqual(bytes);
      await expect(page.getByText("File attached to this draft.", { exact: true })).toBeVisible();
    });
    await step("a 4 MiB file attaches and an oversized selection is explained", async () => {
      await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
        name: "valid-large.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.alloc(4 * 1024 * 1024),
      });
      await expect(
        page.getByRole("button", { name: "Download valid-large.bin", exact: true }),
      ).toBeEnabled();
      await page.getByRole("button", { name: "Remove valid-large.bin", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Download valid-large.bin", exact: true }),
      ).toHaveCount(0);
      await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
        name: "large.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      });
      await expect(
        page.getByRole("alert").getByText(EMAIL_ATTACHMENT_LIMIT, { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Remove proposal.bin", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Download proposal.bin", exact: true }),
      ).not.toBeVisible();
      await expect(page.getByText("File removed from this draft.", { exact: true })).toBeVisible();
    });
    await step(
      "a confirmed upload survives a failed refresh and retry never repeats the upload",
      async () => {
        let fail = false,
          uploads = 0;
        await page.route(attachmentRequests, async (route) => {
          if (route.request().method() === "POST") {
            uploads++;
            fail = true;
            await route.continue();
            return;
          }
          if (fail) {
            fail = false;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "unavailable", message: "Files could not be refreshed." },
              }),
            });
            return;
          }
          await route.continue();
        });
        await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
          name: "final-proposal.bin",
          mimeType: "application/octet-stream",
          buffer: bytes,
        });
        await expect(page.getByText("File attached to this draft.", { exact: true })).toBeVisible();
        await expect(
          page.getByText("Files could not be refreshed.", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Send to local outbox", exact: true }),
        ).toBeDisabled();
        await page.getByRole("button", { name: "Refresh files", exact: true }).click();
        await expect(
          page.getByRole("button", { name: "Download final-proposal.bin", exact: true }),
        ).toBeVisible();
        expect(uploads).toBe(1);
        await page.unroute(attachmentRequests);
      },
    );
    await step("a lost upload receipt finishes once with Retry upload", async () => {
      let posts = 0;
      await page.route(attachmentRequests, async (route) => {
        if (route.request().method() !== "POST" || ++posts > 1) {
          await route.continue();
          return;
        }
        // Commit on the server, then lose the receipt before the browser sees it.
        const committed = await route.fetch();
        expect(committed.status()).toBe(201);
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "unavailable", message: "Upload receipt unavailable." },
          }),
        });
      });
      await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
        name: "signed-proposal.bin",
        mimeType: "application/octet-stream",
        buffer: bytes,
      });
      await expect(
        page.getByText("File upload was not confirmed. Retry upload to finish it safely.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Send to local outbox", exact: true }),
      ).toBeDisabled();
      await page.getByRole("button", { name: "Retry upload", exact: true }).click();
      await expect(page.getByText("File attached to this draft.", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Download signed-proposal.bin", exact: true }),
      ).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Retry upload", exact: true })).toHaveCount(0);
      expect(posts).toBe(2);
      await page.unroute(attachmentRequests);
    });
    await step("saved files survive a reload and appear in the dark reader", async () => {
      await page.getByRole("button", { name: "Close editor", exact: true }).click();
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).toHaveCount(0);
      await page.reload();
      await nav("Drafts");
      await page.getByRole("button", { name: "Read A proposal with files", exact: true }).click();
      // Reading a draft opens its inline editor, which lists the saved files in place of the reader.
      await expect(
        page
          .getByRole("region", { name: "Edit draft", exact: true })
          .getByRole("button", { name: "Download final-proposal.bin", exact: true }),
      ).toBeVisible();
      await page.emulateMedia({ colorScheme: "dark" });
    });
    await step("the saved draft delivers once and retains its files in Sent", async () => {
      await openDraftEditor(page);
      await page.getByLabel("To", { exact: true }).fill(recipient);
      await page
        .getByLabel("Message", { exact: true })
        .fill("Please review the attached proposal.");
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      expect((await mailbox(recipient, "user-message", { requireLink: false })).subject).toBe(
        "A proposal with files",
      );
      await nav("Sent");
      await page.getByRole("button", { name: "Read A proposal with files", exact: true }).click();
      // Received files stay folded until the reader opens them.
      await expect(
        page.getByRole("button", { name: "Download final-proposal.bin", exact: true }),
      ).toBeHidden();
      await page
        .getByRole("article")
        .getByRole("region", { name: "Message attachments", exact: true })
        .locator("summary")
        .click();
      await expect(
        page.getByRole("button", { name: "Download final-proposal.bin", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Remove final-proposal.bin", exact: true }),
      ).not.toBeVisible();
      const receipt = await page.request.get(
        `/api/dev/mailbox?to=${encodeURIComponent(recipient)}`,
      );
      const captured = (await receipt.json()) as {
        messages: { attachments: { filename: string; size: number }[] }[];
      };
      expect(captured.messages[0]!.attachments[0]!.filename).toBe("final-proposal.bin");
      expect(captured.messages[0]!.attachments[0]!.size).toBe(bytes.length);
    });
    await step("the sent message's files stay visible above the open reply", async () => {
      await expect(page.getByRole("region", { name: "Reply", exact: true })).toBeVisible();
      const files = page
        .getByRole("article")
        .getByRole("region", { name: "Message attachments", exact: true });
      await expect(files).toContainText("2 files");
      // Opening reveals the short message with its first file above the reply.
      const first = files.getByRole("button", { name: "Download final-proposal.bin", exact: true });
      await expect.poll(() => uncovered(first)).toBe(true);
      // Every file scrolls fully into view; the reply never covers one.
      for (const file of await files.getByRole("button", { name: /^Download / }).all()) {
        await file.scrollIntoViewIfNeeded();
        await expect.poll(() => uncovered(file)).toBe(true);
      }
      note(
        "Only disposable local mail and private local R2 were used. Outbox receipt records metadata/digest; no provider delivery is claimed.",
      );
    });
    // Drive is a hidden beta surface (product-surfaces.ts); --hidden-surfaces shows it.
    if (process.env.SENLO_REVEAL_HIDDEN_SURFACES !== "1") {
      await step(
        "mail files and compose offer no Drive actions while Drive is hidden",
        async () => {
          const files = page
            .getByRole("article")
            .getByRole("region", { name: "Message attachments", exact: true });
          await expect(files.getByRole("button", { name: /to Drive$/ })).toHaveCount(0);
          await page.goto("/app");
          await nav("Compose");
          await page.getByRole("button", { name: "Attach files", exact: true }).click();
          await expect(page.getByLabel("Attach a file", { exact: true })).toBeAttached();
          await expect(
            page.getByRole("button", { name: "Attach from Drive", exact: true }),
          ).toHaveCount(0);
        },
      );
      return;
    }
    await step("a sent file saves to My files in Drive with its exact bytes", async () => {
      const files = page
        .getByRole("article")
        .getByRole("region", { name: "Message attachments", exact: true });
      await files
        .getByRole("button", { name: "Save final-proposal.bin to Drive", exact: true })
        .click();
      await expect(
        files.getByText("Saved final-proposal.bin to My files in Drive.", { exact: true }),
      ).toBeVisible();
      await page.goto("/app/drive");
      await expect(page.getByText("final-proposal.bin", { exact: true })).toBeVisible();
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download final-proposal.bin", exact: true }).click();
      expect(await readFile((await (await download).path())!)).toEqual(bytes);
    });
    await step("a new draft finds the saved file in the Drive picker", async () => {
      await page.goto("/app");
      await nav("Compose");
      await page.getByLabel("Subject", { exact: true }).fill("From Drive");
      await page.getByRole("button", { name: "Attach files", exact: true }).click();
      await page.getByRole("button", { name: "Attach from Drive", exact: true }).click();
      const picker = page.getByRole("region", { name: "Attach from Drive", exact: true });
      await picker.getByRole("searchbox", { name: "Search Drive" }).fill("final");
      await picker.getByRole("button", { name: "Search", exact: true }).click();
      await expect(picker.getByRole("listitem")).toHaveCount(1);
    });
    await step("the picked Drive file is attached with its exact bytes", async () => {
      const picker = page.getByRole("region", { name: "Attach from Drive", exact: true });
      await picker.getByRole("button", { name: "Attach final-proposal.bin", exact: true }).click();
      await expect(
        page.getByText("Attached final-proposal.bin from Drive.", { exact: true }),
      ).toBeVisible();
      await expect(picker).toHaveCount(0);
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download final-proposal.bin", exact: true }).click();
      expect(await readFile((await (await download).path())!)).toEqual(bytes);
    });
  },
});
