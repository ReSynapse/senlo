import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { uncovered } from "../lib/reader-layout.ts";

export default defineFlow({
  name: "mail-original",
  description:
    "A real owned import preserves a long MIME message and its binary attachment; the inbox reader explains its shortened text and downloads the complete original and file exactly.",
  async run({ page, step, uniqueEmail, note }) {
    const subject = "A long preserved conversation";
    const attachment = Buffer.from([0, 1, 254, 255, 10, 42]);
    const original = Buffer.from(
      [
        "From: Reader fixture <reader-fixture@example.test>",
        "To: archive@example.test",
        `Subject: ${subject}`,
        "Date: Mon, 01 Jan 2024 09:30:00 +0000",
        "Message-ID: <long-reader-fixture@example.test>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="reader-fixture"',
        "",
        "--reader-fixture",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "A synthetic conversation used only for local reader verification.",
        "Preserved content beyond the reading preview. ".repeat(3000),
        "ORIGINAL-ONLY-TAIL",
        "--reader-fixture",
        'Content-Type: application/octet-stream; name="reader-proof.bin"',
        'Content-Disposition: attachment; filename="reader-proof.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        attachment.toString("base64"),
        "--reader-fixture--",
        "",
      ].join("\r\n"),
    );
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const preserved = () => page.getByRole("region", { name: "Preserved original message" });
    await step("an owned import saves a long synthetic message and its binary file", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Original reader preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("original"));
      await page.getByLabel("Password", { exact: true }).fill("reader-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      const { mailboxes } = await boxes.json(),
        jobId = randomUUID();
      const created = await page.request.post("/api/mail-imports", {
        data: {
          id: jobId,
          mailboxId: mailboxes[0].id,
          name: "Long reader fixture",
          source: "eml",
          expectedCount: 1,
          metadata: "{}",
        },
      });
      expect(created.status()).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${jobId}/entries`, {
        data: {
          entries: [
            {
              sourceKey: hash(Buffer.from("long-reader.eml")),
              filename: "long-reader.eml",
              sha256: hash(original),
              size: original.length,
              metadata: "{}",
              folder: "inbox",
              originFolder: "inbox",
              receivedAt: "2024-01-01T09:30:00.000Z",
              unread: true,
              starred: false,
              labels: ["Reader fixture"],
            },
          ],
        },
      });
      expect(registered.status()).toBe(200);
      const { entries } = await registered.json();
      const uploaded = await page.request.put(
        `/api/mail-imports/${jobId}/entries/${entries[0].id}/content`,
        {
          data: original,
          headers: { "content-type": "application/octet-stream" },
        },
      );
      expect(uploaded.status()).toBe(200);
      const finished = await page.request.post(`/api/mail-imports/${jobId}/complete`, { data: {} });
      expect(finished.status()).toBe(200);
      expect((await finished.json()).reconciled).toBe(true);
      await page.reload();
      await expect(
        page.getByRole("button", { name: `Read ${subject}`, exact: true }),
      ).toBeVisible();
    });
    await step(
      "the inbox reader explains its shortened view and offers the preserved original",
      async () => {
        await page.getByRole("button", { name: `Read ${subject}`, exact: true }).click();
        await preserved().scrollIntoViewIfNeeded();
        await expect(preserved()).toContainText("This message is shortened here.");
        await expect(page.getByText("ORIGINAL-ONLY-TAIL", { exact: true })).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Download reader-proof.bin", exact: true }),
        ).toBeHidden();
        await page
          .getByRole("article")
          .getByRole("region", { name: "Message attachments", exact: true })
          .locator("summary")
          .click();
        await expect(
          page.getByRole("button", { name: "Download reader-proof.bin", exact: true }),
        ).toBeEnabled();
      },
    );
    await step("the long message's files scroll fully into view above the open reply", async () => {
      await expect(page.getByRole("region", { name: "Reply", exact: true })).toBeVisible();
      const files = page
        .getByRole("article")
        .getByRole("region", { name: "Message attachments", exact: true });
      await files.scrollIntoViewIfNeeded();
      await expect.poll(() => uncovered(files)).toBe(true);
    });
    await step(
      "reader downloads contain the full original tail and exact attachment bytes",
      async () => {
        const originalDownload = page.waitForEvent("download");
        await preserved()
          .getByRole("button", { name: "Download full message", exact: true })
          .click();
        const eml = await originalDownload;
        expect(eml.suggestedFilename()).toBe("original.eml");
        const downloaded = await readFile((await eml.path())!);
        expect(downloaded).toEqual(original);
        expect(downloaded.includes(Buffer.from("ORIGINAL-ONLY-TAIL"))).toBe(true);
        const fileDownload = page.waitForEvent("download");
        await page.getByRole("button", { name: "Download reader-proof.bin", exact: true }).click();
        const file = await fileDownload;
        expect(file.suggestedFilename()).toBe("reader-proof.bin");
        expect(await readFile((await file.path())!)).toEqual(attachment);
      },
    );
    await step("a dark reader reload keeps the original notice and files accessible", async () => {
      await page.reload();
      await page.getByRole("button", { name: `Read ${subject}`, exact: true }).click();
      await page.emulateMedia({ colorScheme: "dark" });
      await preserved().scrollIntoViewIfNeeded();
      await expect(preserved()).toContainText("This message is shortened here.");
      await expect(
        preserved().getByRole("button", { name: "Download full message", exact: true }),
      ).toBeEnabled();
      expect(
        await page.locator("body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    });
    note(
      "Synthetic MIME exceeding the 100,000-character reading preview was imported through the actual owned local HTTP journal. Reader downloads matched the complete original and attachment exactly. No provider delivery, real mailbox or hosted behavior is claimed.",
    );
  },
});
