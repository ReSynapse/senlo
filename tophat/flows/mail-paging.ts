import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

const COUNT = 55;
const LONG_END = "This sentence closes the long message.";

export default defineFlow({
  name: "mail-paging",
  description:
    "Load older mail past the first page, return to the tab without losing loaded pages, and read a long message in full.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("paging");
    const rows = page.locator(".message-row");
    const older = page.getByRole("button", { name: "Load older messages", exact: true });
    const refresh = page.getByRole("button", { name: "Refresh messages", exact: true });
    const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    /** Imports COUNT plain messages, one minute apart; the newest has a long body. */
    async function importMessages(box: { id: string; address: string }) {
      const id = randomUUID();
      const files = Array.from({ length: COUNT }, (_, at) => {
        const minute = COUNT - at;
        const receivedAt = new Date(Date.UTC(2026, 9, 30, 9, minute)).toISOString();
        const text =
          at === 0
            ? `${"A long first paragraph that keeps going. ".repeat(80)}${LONG_END}`
            : `Short body ${at}.`;
        const bytes = Buffer.from(
          [
            `From: Pat ${at} <pat${at}@example.test>`,
            `To: ${box.address}`,
            `Subject: Paged message ${String(at).padStart(2, "0")}`,
            `Message-ID: <${randomUUID()}@example.test>`,
            `Date: ${new Date(receivedAt).toUTCString()}`,
            "Content-Type: text/plain; charset=utf-8",
            "",
            text,
            "",
          ].join("\r\n"),
        );
        return { filename: `${at}.eml`, bytes, receivedAt };
      });
      expect(
        (
          await page.request.post("/api/mail-imports", {
            data: {
              id,
              mailboxId: box.id,
              name: "Paging fixture",
              source: "eml",
              expectedCount: COUNT,
              metadata: "{}",
            },
          })
        ).status(),
      ).toBe(200);
      for (let at = 0; at < files.length; at += 50) {
        const batch = files.slice(at, at + 50);
        const registered = await page.request.post(`/api/mail-imports/${id}/entries`, {
          data: {
            entries: batch.map((file) => ({
              sourceKey: hash(Buffer.from(file.filename)),
              filename: file.filename,
              sha256: hash(file.bytes),
              size: file.bytes.length,
              metadata: "{}",
              folder: "inbox",
              originFolder: "inbox",
              receivedAt: file.receivedAt,
              unread: true,
              starred: false,
              labels: [],
            })),
          },
        });
        expect(registered.status()).toBe(200);
        const entries = (await registered.json()).entries as { id: string; filename: string }[];
        for (const [index, entry] of entries.entries()) {
          const file = batch.find((item) => item.filename === entry.filename)!;
          // Fixture setup only: spread the uploads over simulated client
          // addresses so the 20-per-minute transfer limiter does not stall it.
          const client = `198.18.${200 + Math.floor(at / 50)}.${10 + Math.floor(index / 15)}`;
          const uploaded = await page.request.put(
            `/api/mail-imports/${id}/entries/${entry.id}/content`,
            {
              data: file.bytes,
              headers: {
                "content-type": "application/octet-stream",
                "cf-connecting-ip": client,
              },
            },
          );
          expect(uploaded.status()).toBe(200);
        }
      }
      expect(
        (await page.request.post(`/api/mail-imports/${id}/complete`, { data: {} })).status(),
      ).toBe(200);
    }

    await step("a mailbox with more than one page offers older mail", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Paging reader");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      await page.goto((await mailbox(email, "verify-email")).link);
      await expect(page).toHaveURL(/\/app/);
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      await importMessages((await boxes.json()).mailboxes[0]);
      await refresh.click();
      await expect(rows).toHaveCount(50);
      await expect(older).toBeVisible();
    });

    await step("load older appends the remaining messages", async () => {
      await older.click();
      await expect(rows).toHaveCount(COUNT);
      await expect(older).toHaveCount(0);
      // Rows off screen skip layout (content-visibility); focus still brings them into view.
      const last = rows.last();
      await last.focus();
      await expect(last).toBeFocused();
      await expect(last).toBeInViewport();
      await expect(last).toContainText("Paged message 54");
      await expect(last).toContainText("Short body 54.");
      await rows.first().focus();
      await expect(rows.first()).toBeInViewport();
      // The newest row's long body arrives as a preview (phones hide rows under the reader).
      await expect(rows.first()).toContainText("Paged message 00");
      await expect(rows.first()).not.toContainText(LONG_END);
    });

    await step("returning to the tab keeps every loaded page", async () => {
      await page.getByRole("button", { name: "Read Paged message 00", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Paged message 00", exact: true }),
      ).toBeVisible();
      // Past the 30 s fresh window, a return reads the first page and merges it.
      await page.clock.setSystemTime(new Date(Date.now() + 31_000));
      const read = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/mail",
      );
      await page.evaluate(() => {
        window.dispatchEvent(new FocusEvent("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await read;
      await expect(
        page.getByRole("status").filter({ hasText: "Checking for new mail" }),
      ).toHaveCount(0);
      await expect(rows).toHaveCount(COUNT);
      await expect(older).toHaveCount(0);
      await expect(
        page.getByRole("heading", { name: "Paged message 00", exact: true }),
      ).toBeVisible();
      // The row carried a preview; the reader shows the whole body.
      await expect(page.locator(".conversation-scroll-area")).toContainText(LONG_END);
      note(
        `Local synthetic import of ${COUNT} messages; the return is a dispatched focus event after moving the page clock past the fresh window.`,
      );
    });
  },
});
