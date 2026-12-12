import { createHash, randomUUID } from "node:crypto";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";

export default defineFlow({
  name: "mail-recipients",
  description:
    "Preserve canonical recipient/thread headers, prepare Reply and Reply all without leaking BCC, recover unfinished recipient lists, then capture a threaded multi-recipient send locally.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("recipient-owner"),
      reply = uniqueEmail("reply-target"),
      visible = uniqueEmail("visible"),
      copy = uniqueEmail("copy"),
      hidden = uniqueEmail("hidden");
    const sourceSubject = "Recipient conversation",
      replySubject = "Re: Recipient conversation";
    let owned = "",
      mailboxId = "",
      sourceId = "",
      sentId = "";
    const recipients = () => page.getByRole("region", { name: "Message recipients", exact: true });
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    await step(
      "an owned MIME import retains canonical recipients and RFC thread headers",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Recipient preview");
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill("recipient-preview-1234");
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
        ).toBeVisible();
        const verification = await mailbox(email, "verify-email");
        await page.goto(verification.link);
        await expect(page).toHaveURL(/\/app/);
        const boxes = await page.request.get("/api/mailboxes");
        expect(boxes.status()).toBe(200);
        const box = (await boxes.json()).mailboxes[0];
        owned = box.address;
        mailboxId = box.id;
        const original = Buffer.from(
          [
            "From: Thread sender <sender@example.test>",
            `To: ${owned}, ${visible}`,
            `Cc: ${copy}, ${owned}`,
            `Bcc: ${hidden}`,
            `Reply-To: Replies <${reply}>`,
            `Subject: ${sourceSubject}`,
            "Date: Mon, 01 Jan 2024 09:30:00 +0000",
            "Message-ID: <recipient-source@example.test>",
            "In-Reply-To: <recipient-parent@example.test>",
            "References: <recipient-root@example.test> <recipient-parent@example.test>",
            "Content-Type: text/plain; charset=utf-8",
            "",
            "Synthetic recipient conversation.",
            "",
          ].join("\r\n"),
        );
        const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex"),
          job = randomUUID();
        const created = await page.request.post("/api/mail-imports", {
          data: {
            id: job,
            mailboxId: box.id,
            name: "Recipient fixture",
            source: "eml",
            expectedCount: 1,
            metadata: "{}",
          },
        });
        expect(created.status()).toBe(200);
        const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
          data: {
            entries: [
              {
                sourceKey: hash(Buffer.from("recipients.eml")),
                filename: "recipients.eml",
                sha256: hash(original),
                size: original.length,
                metadata: "{}",
                folder: "inbox",
                originFolder: "inbox",
                receivedAt: "2024-01-01T09:30:00.000Z",
                unread: true,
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
          { data: original, headers: { "content-type": "application/octet-stream" } },
        );
        expect(uploaded.status()).toBe(200);
        sourceId = (await uploaded.json()).entry.mailId;
        expect(sourceId).toBeTruthy();
        expect(
          (await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} })).status(),
        ).toBe(200);
        await page.goto(`/app?mail=${encodeURIComponent(sourceId)}`);
        await expect(page.getByRole("heading", { name: sourceSubject, exact: true })).toBeVisible();
      },
    );
    await step(
      "the reader preserves visible To and CC without inventing an imported delivery address",
      async () => {
        await expect(recipients()).toContainText(`To: ${owned}, ${visible}`);
        await expect(recipients()).toContainText(`CC: ${copy}`);
        await expect(recipients()).not.toContainText(hidden);
        // Thread headers stay on the message for replies; the reader no longer lists them.
        const source = (await (await page.request.get(`/api/mail/${sourceId}`)).json()).message;
        expect((source.replyTo ?? []).join(" ")).toContain(reply);
        expect(source.rfcMessageId).toBe("<recipient-source@example.test>");
        expect(source.inReplyTo).toEqual(["<recipient-parent@example.test>"]);
      },
    );
    await step(
      "Reply targets Reply-To and Reply all excludes owned addresses and BCC",
      async () => {
        await page.getByRole("button", { name: "Reply", exact: true }).click();
        await page.locator(".composition-pane").locator(".composition-envelope > summary").click();
        await page.locator(".composition-pane").getByText("CC and BCC", { exact: true }).click();
        await expect(page.getByLabel("To", { exact: true })).toHaveValue(reply);
        await expect(page.getByLabel("CC", { exact: true })).toHaveValue("");
        await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Reply all", exact: true }).click();
        await page.locator(".composition-pane").locator(".composition-envelope > summary").click();
        await expect(page.getByLabel("To", { exact: true })).toHaveValue(`${reply}, ${visible}`);
        await expect(page.getByLabel("CC", { exact: true })).toHaveValue(copy);
        await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("");
        await page.getByLabel("CC", { exact: true }).fill(`${copy}, unfinished@`);
        await page.getByLabel("BCC", { exact: true }).fill("private unfinished@");
        await page
          .getByLabel("Message", { exact: true })
          .fill("A locally captured threaded reply.");
        await expect(page.getByText(/You can still save an unfinished draft/)).toBeVisible();
      },
    );
    await step(
      "reload recovers unfinished CC and BCC and saving preserves them exactly",
      async () => {
        let requested = false;
        let release!: () => void;
        let finish!: () => void;
        let routeError: unknown;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const completed = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const sourceUrl = `**/api/mail/${sourceId}`;
        await page.route(
          sourceUrl,
          async (route) => {
            try {
              if (route.request().method() === "GET") {
                requested = true;
                await held;
              }
              await route.continue();
            } catch (caught) {
              routeError = caught;
            } finally {
              finish();
            }
          },
          { times: 1 },
        );
        try {
          page.once("dialog", async (dialog) => {
            await dialog.accept();
          });
          await page.reload();
          await page.getByRole("button", { name: "Resume draft", exact: true }).click();
          await expect.poll(() => requested).toBe(true);
          await expect(page.getByLabel("CC", { exact: true })).toHaveValue(`${copy}, unfinished@`);
          await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("private unfinished@");
          await expect(page.getByLabel("BCC", { exact: true })).toBeEditable();
          await expect(
            page.getByRole("button", { name: "Save draft", exact: true }),
          ).toBeDisabled();
          await expect(
            page.getByRole("button", { name: "Send to local outbox", exact: true }),
          ).toBeDisabled();
          await expect(
            page.getByRole("button", { name: "Attach files", exact: true }),
          ).toBeDisabled();
          await expect(
            page.getByText(
              "Your draft is kept here. Saving will be available when the mailbox is ready.",
              { exact: true },
            ),
          ).toBeVisible();
        } finally {
          release();
          if (requested) await completed;
          await page.unroute(sourceUrl);
        }
        if (routeError) throw routeError;
        await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeEnabled();
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        // The saved editor closes; an empty reply bar may rest again under the source.
        await expect(page.locator(".composition-pane:not(.reply-resting)")).toHaveCount(0);
        await nav("Drafts");
        await page.getByRole("button", { name: `Read ${replySubject}`, exact: true }).click();
        await openDraftEditor(page);
        await expect(page.getByLabel("CC", { exact: true })).toHaveValue(`${copy}, unfinished@`);
        await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("private unfinished@");
      },
    );
    await step(
      "a local multi-recipient send keeps BCC outside headers and carries the source thread",
      async () => {
        await page.getByLabel("CC", { exact: true }).fill(`${copy}, ${reply}`);
        await page.getByLabel("BCC", { exact: true }).fill(hidden);
        await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
        await expect(
          page.getByRole("region", { name: "Edit draft", exact: true }),
        ).not.toBeVisible();
        const response = await page.request.get(`/api/dev/mailbox?to=${encodeURIComponent(reply)}`);
        expect(response.status()).toBe(200);
        const capture = (await response.json()).messages.find(
          (message: { template: string }) => message.template === "user-message",
        );
        expect(capture).toBeTruthy();
        expect(capture.toRecipients).toEqual([reply, visible]);
        expect(capture.cc).toEqual([copy]);
        expect(capture.bcc).toEqual([hidden]);
        expect(Object.keys(capture.headers).map((key) => key.toLowerCase())).not.toContain("bcc");
        expect(capture.headers["In-Reply-To"]).toBe("<recipient-source@example.test>");
        expect(capture.headers.References).toBe(
          "<recipient-root@example.test> <recipient-parent@example.test> <recipient-source@example.test>",
        );
        await nav("Sent");
        await page.getByRole("button", { name: `Read ${replySubject}`, exact: true }).click();
        await expect(recipients().getByText(`CC: ${copy}`, { exact: true })).toBeVisible();
        await expect(recipients()).toContainText(`BCC (your copy only): ${hidden}`);
        const sent = await page.request.get("/api/mail?folder=sent");
        expect(sent.status()).toBe(200);
        const message = (await sent.json()).messages.find(
          (item: { subject: string }) => item.subject === replySubject,
        );
        sentId = message.id;
        expect(message.cc).toBe(copy);
        expect(message.bcc).toBe(hidden);
        expect(message.rfcMessageId).toBeNull();
        expect(message.providerMessageId).toBeNull();
        expect(message.replyToId).toBe(sourceId);
      },
    );
    await step(
      "Reply from Sent targets its visible recipients and never copies private BCC",
      async () => {
        await page.getByRole("button", { name: "Reply", exact: true }).click();
        await page.locator(".composition-pane").locator(".composition-envelope > summary").click();
        await expect(page.getByLabel("To", { exact: true })).toHaveValue(`${reply}, ${visible}`);
        await expect(page.getByLabel("CC", { exact: true })).toHaveValue("");
        await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("");
        await page.keyboard.press("Escape");
        await page.emulateMedia({ colorScheme: "dark" });
        await page.goto(`/app?mail=${encodeURIComponent(sentId)}`);
        await expect(recipients()).toContainText(`BCC (your copy only): ${hidden}`);
        note(
          "Synthetic owned imports and captured local sends only. BCC is separate provider envelope metadata; no real message or provider delivery was sent or claimed.",
        );
      },
    );
    await step(
      "a real local inbound fixture keeps its catch-all delivery address out of the reader and Reply all, and says which address the reply comes from",
      async () => {
        const fixture = await page.request.post("/api/dev/forwarding", {
          data: { mailboxId, mode: "accepted" },
        });
        expect(fixture.status()).toBe(200);
        const receipt = await fixture.json();
        expect(receipt.deliveryIds).toEqual([]);
        const response = await page.request.get(`/api/mail/${receipt.mailId}`);
        expect(response.status()).toBe(200);
        const incoming = (await response.json()).message;
        expect(incoming.envelopeTo).toBeTruthy();
        expect(incoming.envelopeTo).not.toBe(owned);
        await page.goto(`/app?mail=${encodeURIComponent(receipt.mailId)}`);
        await expect(recipients()).not.toContainText("Delivered to:");
        await page.getByRole("button", { name: "Reply all", exact: true }).click();
        await expect(page.getByLabel("To", { exact: true })).toHaveValue(
          "sender@incoming.example.test",
        );
        await expect(page.getByLabel("CC", { exact: true })).toHaveValue("");
        await expect(page.getByLabel("BCC", { exact: true })).toHaveValue("");
        // Replies leave from the mailbox, not the catch-all address (PRIV-11).
        await expect(
          page.locator(".composition-pane").getByText("Replies come from", { exact: false }),
        ).toHaveText(`Replies come from ${owned}.`);
      },
    );
  },
});
