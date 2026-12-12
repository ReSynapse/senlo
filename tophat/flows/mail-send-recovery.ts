import { createHash, randomUUID } from "node:crypto";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";

export default defineFlow({
  name: "mail-send-recovery",
  description:
    "Recover a lost send receipt without repeating delivery, then explicitly review retained uncertain drafts and send only after a separate human action.",
  expected: {
    responses: [
      { status: 503, path: /^\/api\/mail\/[^/]+\/send$/ },
      { status: 404, path: /^\/api\/mail-send-attempts\/[^/]+$/ },
    ],
    console: [
      /status of 503.*\/api\/mail\/[^/]+\/send/,
      /status of 404.*\/api\/mail-send-attempts\/[^/]+/,
    ],
  },
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const owner = uniqueEmail("send-recovery"),
      recipient = uniqueEmail("send-target");
    let box = "",
      acceptedId = "",
      editableId = "";
    const history = () => page.getByRole("region", { name: "Send check", exact: true });
    const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    async function compose() {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Compose", exact: true }).click();
    }
    async function capturedCount() {
      const response = await page.request.get(
        `/api/dev/mailbox?to=${encodeURIComponent(recipient)}`,
      );
      expect(response.status()).toBe(200);
      return (await response.json()).messages.filter(
        (message: { template: string }) => message.template === "user-message",
      ).length;
    }
    async function retainedDraft(subject: string) {
      const created = await page.request.post("/api/mail/drafts", {
        data: {
          requestId: crypto.randomUUID(),
          mailboxId: box,
          to: recipient,
          cc: "copy@example.test",
          bcc: "private@example.test",
          subject,
          text: "Synthetic retained draft. No live email.",
          replyToId: null,
        },
      });
      expect(created.status()).toBe(201);
      const source = (await created.json()).message;
      const inventory = await page.request.get(`/api/mailboxes/${box}/export`);
      expect(inventory.status()).toBe(200);
      let entries = (await inventory.json()).entries;
      // The small local fixture still honors the export's explicit paging.
      let cursor = (await inventory.json()).nextCursor;
      while (!entries.some((entry: { id: string }) => entry.id === source.id) && cursor) {
        const next = await page.request.get(
          `/api/mailboxes/${box}/export?cursor=${encodeURIComponent(cursor)}`,
        );
        expect(next.status()).toBe(200);
        const body = await next.json();
        entries = [...entries, ...body.entries];
        cursor = body.nextCursor;
      }
      const item = entries.find((entry: { id: string }) => entry.id === source.id);
      expect(item).toBeTruthy();
      const expected = encodeURIComponent(item.fingerprint);
      const described = await page.request.get(
        `/api/mail/${source.id}/export?fingerprint=${expected}`,
      );
      expect(described.status()).toBe(200);
      const descriptor = await described.json();
      const raw = await page.request.get(
        `/api/mail/${source.id}/export-content?fingerprint=${expected}`,
      );
      expect(raw.status()).toBe(200);
      const content = await raw.body();
      descriptor.message.deliveryState = "uncertain";
      // Historical pointers from a backup never become executable local work.
      descriptor.message.activeSendAttemptId = randomUUID();
      descriptor.message.sendRevision = 700;
      const job = randomUUID();
      expect(
        (
          await page.request.post("/api/mail-imports", {
            data: {
              id: job,
              mailboxId: box,
              name: `Retained ${subject}`,
              source: "portable",
              expectedCount: 1,
              metadata: "{}",
            },
          })
        ).status(),
      ).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
        data: {
          entries: [
            {
              sourceKey: hash(Buffer.from(source.id)),
              filename: "retained.eml",
              sha256: hash(content),
              size: content.length,
              metadata: JSON.stringify({ format: "senlo-portable-message-v1", descriptor }),
              folder: "drafts",
              originFolder: "drafts",
              receivedAt: descriptor.message.receivedAt,
              unread: false,
              starred: false,
              labels: [],
            },
          ],
        },
      });
      expect(registered.status()).toBe(200);
      const entry = (await registered.json()).entries[0];
      const uploaded = await page.request.put(
        `/api/mail-imports/${job}/entries/${entry.id}/content`,
        {
          data: content,
          headers: { "content-type": "application/octet-stream" },
        },
      );
      expect(uploaded.status()).toBe(200);
      const restored = (await uploaded.json()).entry.mailId;
      expect(
        (await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} })).status(),
      ).toBe(200);
      const read = await page.request.get(`/api/mail/${restored}`);
      const message = (await read.json()).message;
      expect(message.deliveryState).toBe("uncertain");
      expect(message.activeSendAttemptId).toBeNull();
      expect(message.sendRevision).toBe(0);
      return restored as string;
    }
    async function openReview(id: string) {
      await page.goto(`/app?mail=${encodeURIComponent(id)}`);
      await expect(history()).toBeVisible();
      await history().getByRole("button", { name: "Start review", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Start review", exact: true });
      await expect(
        dialog.getByRole("button", { name: "Start review", exact: true }),
      ).toBeDisabled();
      await dialog.getByRole("checkbox").check();
      await dialog.getByRole("button", { name: "Start review", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(history()).toContainText("time unknown");
    }
    await step(
      "a verified owner saves a draft and a lost response leaves one captured send",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Send recovery preview");
        await page.getByLabel("Email", { exact: true }).fill(owner);
        await page.getByLabel("Password", { exact: true }).fill("send-recovery-preview-1234");
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
        ).toBeVisible();
        await page.goto((await mailbox(owner, "verify-email")).link);
        await expect(page).toHaveURL(/\/app/);
        box = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
        await compose();
        await page.getByLabel("To", { exact: true }).fill(recipient);
        await page.getByLabel("Subject", { exact: true }).fill("Lost send response");
        await page.getByLabel("Message", { exact: true }).fill("One captured local send.");
        let lost = false;
        await page.route("**/api/mail/*/send", async (route) => {
          if (!lost && route.request().method() === "POST") {
            lost = true;
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "unavailable", message: "Send receipt unavailable." },
              }),
            });
          } else await route.continue();
        });
        await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
        await expect(
          page.getByText("Send receipt unavailable.", { exact: true }).first(),
        ).toBeVisible();
        await expect.poll(capturedCount).toBe(1);
        await page.unroute("**/api/mail/*/send");
        await page.keyboard.press("Escape");
      },
    );
    await step(
      "reload retains the send identity and checking reconciles acceptance without dispatch",
      async () => {
        await page.reload();
        const pending = page.getByRole("region", {
          name: "Unconfirmed send requests",
          exact: true,
        });
        await expect(pending).toBeVisible();
        await pending.getByRole("button", { name: "Check send request", exact: true }).click();
        await expect(pending).not.toBeVisible();
        expect(await capturedCount()).toBe(1);
      },
    );
    await step(
      "portable uncertain drafts retain locks and create no executable attempt history",
      async () => {
        acceptedId = await retainedDraft("Review accepted retained draft");
        editableId = await retainedDraft("Review editable retained draft");
        expect(await capturedCount()).toBe(1);
        const attempts = await page.request.get(`/api/mail/${acceptedId}/send-attempts`);
        expect((await attempts.json()).attempts).toEqual([]);
        await page.goto(`/app?mail=${encodeURIComponent(acceptedId)}`);
        await expect(page.getByRole("button", { name: "Edit draft", exact: true })).toBeDisabled();
      },
    );
    await step(
      "an acknowledged admin review records acceptance without fabricating delivery",
      async () => {
        await openReview(acceptedId);
        await history().getByRole("button", { name: "It was sent", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Mark as sent", exact: true });
        await expect(
          dialog.getByRole("button", { name: "Mark as sent", exact: true }),
        ).toBeDisabled();
        await dialog.getByRole("checkbox").check();
        await dialog.getByRole("button", { name: "Mark as sent", exact: true }).click();
        await expect(dialog).not.toBeVisible();
        const message = (await (await page.request.get(`/api/mail/${acceptedId}`)).json()).message;
        expect(message.folder).toBe("sent");
        expect(message.providerMessageId).toBeNull();
        expect(message.rfcMessageId).toBeNull();
        expect(await capturedCount()).toBe(1);
        // A settled send needs no explanation in the reader.
        await expect(history()).not.toBeVisible();
      },
    );
    await step(
      "non-acceptance review unlocks editing and a separate human Send creates one new attempt",
      async () => {
        await openReview(editableId);
        await history().getByRole("button", { name: "It wasn't sent", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Mark as not sent", exact: true });
        await dialog.getByRole("checkbox").check();
        await dialog.getByRole("button", { name: "Mark as not sent", exact: true }).click();
        await expect(dialog).not.toBeVisible();
        expect(await capturedCount()).toBe(1);
        await openDraftEditor(page);
        await page
          .getByLabel("Message", { exact: true })
          .fill("Reviewed and deliberately sent as a new attempt.");
        // Hold the request so the in-flight write-ahead record is observable.
        let release = () => {},
          reached = () => {};
        const held = new Promise<void>((resolve) => (release = resolve)),
          inFlight = new Promise<void>((resolve) => (reached = resolve));
        await page.route("**/api/mail/*/send", async (route) => {
          reached();
          await held;
          await route.continue();
        });
        await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
        await inFlight;
        await expect(
          page.getByRole("region", { name: "Unconfirmed send requests", exact: true }),
        ).toHaveCount(0);
        const sent = page.waitForResponse((response) =>
          /^\/api\/mail\/[^/]+\/send$/.test(new URL(response.url()).pathname),
        );
        release();
        await sent;
        await page.unroute("**/api/mail/*/send");
        await expect(
          page.getByRole("region", { name: "Edit draft", exact: true }),
        ).not.toBeVisible();
        await expect.poll(capturedCount).toBe(2);
        const response = await page.request.get(`/api/mail/${editableId}/send-attempts`);
        const rows = (await response.json()).attempts;
        expect(rows).toHaveLength(2);
        expect(rows.map((row: { state: string }) => row.state).sort()).toEqual([
          "accepted",
          "not_accepted",
        ]);
        await page.goto(`/app?mail=${encodeURIComponent(editableId)}`);
        // The reader shows the sent message with no send check.
        await expect(page.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
        await expect(history()).not.toBeVisible();
      },
    );
    await step(
      "a confirmed missing attempt retries the same identity only after explicit review",
      async () => {
        await compose();
        await page.getByLabel("To", { exact: true }).fill(recipient);
        await page.getByLabel("Subject", { exact: true }).fill("Never reached the server");
        await page
          .getByLabel("Message", { exact: true })
          .fill("Explicit same-intent retry fixture.");
        let stopped = false;
        await page.route("**/api/mail/*/send", async (route) => {
          if (!stopped && route.request().method() === "POST") {
            stopped = true;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                error: { code: "unavailable", message: "Request did not reach the local server." },
              }),
            });
          } else await route.continue();
        });
        await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
        await expect(
          page.getByText("Request did not reach the local server.", { exact: true }).first(),
        ).toBeVisible();
        await page.unroute("**/api/mail/*/send");
        await page.keyboard.press("Escape");
        await page.reload();
        const pending = page.getByRole("region", {
          name: "Unconfirmed send requests",
          exact: true,
        });
        await pending.getByRole("button", { name: "Check send request", exact: true }).click();
        await expect(pending).toContainText("The server has no recorded attempt");
        expect(await capturedCount()).toBe(2);
        await pending.getByRole("button", { name: "Open pending draft", exact: true }).click();
        await pending.getByRole("button", { name: "Retry same send request", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Retry saved send request", exact: true });
        await expect(
          dialog.getByRole("button", { name: "Retry same request", exact: true }),
        ).toBeDisabled();
        await dialog.getByRole("checkbox").check();
        await dialog.getByRole("button", { name: "Retry same request", exact: true }).click();
        await expect(dialog).not.toBeVisible();
        await expect.poll(capturedCount).toBe(3);
        await page.goto(`/app?mail=${encodeURIComponent(editableId)}`);
      },
    );
    await step("an edited missing request is retired before a separate new Send", async () => {
      const created = await page.request.post("/api/mail/drafts", {
        data: {
          requestId: crypto.randomUUID(),
          mailboxId: box,
          to: recipient,
          subject: "Superseded local request",
          text: "Before editing.",
          replyToId: null,
        },
      });
      expect(created.status()).toBe(201);
      const draft = (await created.json()).message;
      await page.goto(`/app?mail=${encodeURIComponent(draft.id)}`);
      await openDraftEditor(page);
      await page.route("**/api/mail/*/send", async (route) => {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "unavailable", message: "Unclaimed request retained locally." },
          }),
        });
      });
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      await expect(
        page.getByText("Unclaimed request retained locally.", { exact: true }).first(),
      ).toBeVisible();
      await page.unroute("**/api/mail/*/send");
      await page.keyboard.press("Escape");
      const pending = page.getByRole("region", { name: "Unconfirmed send requests", exact: true });
      await pending.getByRole("button", { name: "Open pending draft", exact: true }).click();
      await openDraftEditor(page);
      await page.getByLabel("Message", { exact: true }).fill("Reviewed newer content.");
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).not.toBeVisible();
      await pending.getByRole("button", { name: "Check send request", exact: true }).click();
      await expect(
        pending.getByRole("button", { name: "Retry same send request", exact: true }),
      ).toBeDisabled();
      await pending.getByRole("button", { name: "Retire superseded request", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Retire superseded request", exact: true });
      await expect(
        dialog.getByRole("button", { name: "Retire old request", exact: true }),
      ).toBeDisabled();
      await dialog.getByRole("checkbox").check();
      await dialog.getByRole("button", { name: "Retire old request", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(pending).not.toBeVisible();
      expect(await capturedCount()).toBe(3);
      await openDraftEditor(page);
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).not.toBeVisible();
      await expect.poll(capturedCount).toBe(4);
      await page.goto(`/app?mail=${encodeURIComponent(editableId)}`);
    });
    await step(
      "a dark sent message shows no send check and stays within the phone viewport",
      async () => {
        await page.emulateMedia({ colorScheme: "dark" });
        expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(
          true,
        );
        await expect(page.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
        await expect(history()).not.toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        note(
          "All sending uses the disposable local outbox. Operator review changes records only; no provider delivery is inferred.",
        );
      },
    );
  },
});
