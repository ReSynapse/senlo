import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-spam",
  description:
    "Review unknown and imported spam evidence, move retained incoming mail through Spam and Trash, and reconcile a lost classification receipt without replaying its write.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/mail\/[^/]+\/spam$/ }],
    console: [/status of 503.*\/api\/mail\/[^/]+\/spam/],
  },
  async run({ page, step, uniqueEmail, note }) {
    const unknownSubject = "Forged spam headers remain unknown",
      protonSubject = "Proton archive spam conversation",
      proof = Buffer.from([0, 1, 254, 255, 10, 42]);
    let mailboxId = "",
      unknownId = "",
      protonId = "";
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    // The reader's top bar carries one flame button: "Mark as spam", or "Not spam" once marked.
    const spamButton = (name: "Mark as spam" | "Not spam") =>
      page.locator(".reader-toolbar").getByRole("button", { name, exact: true });
    async function nav(name: string) {
      const destination = page.getByRole("button", { name, exact: true });
      if (!(await destination.isVisible()))
        await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
      await destination.click();
    }
    async function open(subject: string) {
      await page.getByRole("button", { name: `Read ${subject}`, exact: true }).click();
      await expect(page.getByRole("heading", { name: subject, exact: true })).toBeVisible();
      await expect(spamButton("Mark as spam").or(spamButton("Not spam"))).toBeVisible();
    }
    async function owned(id: string): Promise<Mail> {
      const response = await page.request.get(`/api/mail/${id}`);
      expect(response.status()).toBe(200);
      return (await response.json()).message;
    }
    async function importMessage(source: "eml" | "proton", subject: string) {
      const original = Buffer.from(
        [
          "From: Spam fixture <forged@example.test>",
          "To: archive@example.test",
          `Subject: ${subject}`,
          "Date: Mon, 01 Jan 2024 09:30:00 +0000",
          `Message-ID: <${source}-spam-fixture@example.test>`,
          "X-Spam-Flag: YES",
          "X-Spam-Status: Yes, score=999",
          "X-Cloudflare-Spam-Score: 999",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="spam-proof"',
          "",
          "--spam-proof",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Synthetic private message retained during classification. No live mail.",
          "--spam-proof",
          'Content-Type: application/octet-stream; name="spam-proof.bin"',
          'Content-Disposition: attachment; filename="spam-proof.bin"',
          "Content-Transfer-Encoding: base64",
          "",
          proof.toString("base64"),
          "--spam-proof--",
          "",
        ].join("\r\n"),
      );
      const job = randomUUID();
      const created = await page.request.post("/api/mail-imports", {
        data: {
          id: job,
          mailboxId,
          name: `${source} spam fixture`,
          source,
          expectedCount: 1,
          metadata: "{}",
        },
      });
      expect(created.status()).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
        data: {
          entries: [
            {
              sourceKey: hash(Buffer.from(`${source}-spam.eml`)),
              filename: `${source}-spam.eml`,
              sha256: hash(original),
              size: original.length,
              metadata:
                source === "proton"
                  ? JSON.stringify({
                      Version: 1,
                      Payload: { ID: "proton-spam-fixture", WriterType: 0, LabelIDs: ["4"] },
                    })
                  : "{}",
              folder: source === "proton" ? "spam" : "inbox",
              originFolder: "inbox",
              receivedAt: "2024-01-01T09:30:00.000Z",
              unread: false,
              starred: false,
              labels: source === "proton" ? ["Spam"] : [],
            },
          ],
        },
      });
      expect(registered.status()).toBe(200);
      const entry = (await registered.json()).entries[0];
      const uploaded = await page.request.put(
        `/api/mail-imports/${job}/entries/${entry.id}/content`,
        {
          data: original,
          headers: { "content-type": "application/octet-stream" },
        },
      );
      expect(uploaded.status()).toBe(200);
      const imported = (await uploaded.json()).entry;
      expect(imported.mailId).toBeTruthy();
      const complete = await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} });
      expect(complete.status()).toBe(200);
      expect((await complete.json()).reconciled).toBe(true);
      return { id: imported.mailId as string, original };
    }

    await step("forged MIME spam headers do not classify an owned imported message", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Spam classification preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("spam-owner"));
      await page.getByLabel("Password", { exact: true }).fill("spam-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      mailboxId = (await boxes.json()).mailboxes[0].id;
      unknownId = (await importMessage("eml", unknownSubject)).id;
      protonId = (await importMessage("proton", protonSubject)).id;
      const message = await owned(unknownId);
      expect(message.spamVerdict).toBe("unknown");
      expect(message.spamSource).toBe("none");
      expect(message.spamClassifiedAt).toBeNull();
      await page.goto(`/app?mail=${encodeURIComponent(unknownId)}`);
      await expect(page.getByRole("heading", { name: unknownSubject, exact: true })).toBeVisible();
      await expect(spamButton("Mark as spam")).toBeVisible();
      await spamButton("Mark as spam").hover();
      await expect
        .poll(() =>
          spamButton("Mark as spam").evaluate((b) => getComputedStyle(b, "::after").opacity),
        )
        .toBe("1");
    });

    await step(
      "manual Spam classification preserves readable content and exact file bytes",
      async () => {
        await spamButton("Mark as spam").click();
        await expect(spamButton("Not spam")).toBeVisible();
        const message = await owned(unknownId);
        expect(message.folder).toBe("spam");
        expect(message.spamVerdict).toBe("spam");
        expect(message.spamSource).toBe("manual");
        expect(message.spamRevision).toBe(1);
        expect(message.spamClassifiedAt).not.toBeNull();
        expect(message.text).toContain("Synthetic private message retained");
        await page
          .getByRole("article")
          .getByRole("region", { name: "Message attachments", exact: true })
          .locator("summary")
          .click();
        const download = page.waitForEvent("download");
        await page.getByRole("button", { name: "Download spam-proof.bin", exact: true }).click();
        const file = await download;
        expect(file.suggestedFilename()).toBe("spam-proof.bin");
        expect(await readFile((await file.path())!)).toEqual(proof);
        await nav("Spam");
        await page
          .getByRole("searchbox", { name: "Search mail", exact: true })
          .fill("forged@example.test");
        await open(unknownSubject);
        await expect(spamButton("Not spam")).toBeVisible();
      },
    );

    await step("a classified spam copy returns to Spam after Trash and restore", async () => {
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await expect.poll(async () => (await owned(unknownId)).folder).toBe("trash");
      await nav("Trash");
      await open(unknownSubject);
      await page.getByRole("button", { name: "Move to Spam", exact: true }).click();
      await expect.poll(async () => (await owned(unknownId)).folder).toBe("spam");
      await nav("Spam");
      await open(unknownSubject);
      await expect(spamButton("Not spam")).toBeVisible();
      expect((await owned(unknownId)).spamRevision).toBe(1);
    });

    await step("Not spam explicitly returns the retained message to Inbox", async () => {
      await spamButton("Not spam").click();
      await expect(spamButton("Mark as spam")).toBeVisible();
      const message = await owned(unknownId);
      expect(message.folder).toBe("inbox");
      expect(message.spamVerdict).toBe("not_spam");
      expect(message.spamSource).toBe("manual");
      expect(message.spamRevision).toBe(2);
      await nav("Inbox");
      await open(unknownSubject);
      await expect(spamButton("Mark as spam")).toBeVisible();
    });

    await step(
      "Proton archive Spam retains historical provenance and no invented classification time",
      async () => {
        await nav("Spam");
        await open(protonSubject);
        await expect(spamButton("Not spam")).toBeVisible();
        const message = await owned(protonId);
        expect(message.spamSource).toBe("proton_import");
        expect(message.spamClassifiedAt).toBeNull();
        expect(message.spamRevision).toBe(0);
      },
    );

    await step(
      "a committed classification with a lost response is reread without a second POST",
      async () => {
        const path = `/api/mail/${protonId}/spam`,
          pattern = `**${path}`;
        let writes = 0,
          reads = 0,
          handled = false,
          routeError: unknown,
          finish!: () => void;
        const completed = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const observe = (request: import("@playwright/test").Request) => {
          const pathname = new URL(request.url()).pathname;
          if (pathname === path && request.method() === "POST") writes++;
          if (pathname === `/api/mail/${protonId}` && request.method() === "GET") reads++;
        };
        page.on("request", observe);
        await page.route(
          pattern,
          async (route) => {
            handled = true;
            try {
              const committed = await route.fetch();
              expect(committed.status()).toBe(200);
              expect((await committed.json()).message.spamVerdict).toBe("not_spam");
              await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({
                  error: { code: "unavailable", message: "Spam receipt unavailable." },
                }),
              });
            } catch (caught) {
              routeError = caught;
              await route.abort();
            } finally {
              finish();
            }
          },
          { times: 1 },
        );
        try {
          await spamButton("Not spam").click();
          await expect(spamButton("Mark as spam")).toBeVisible();
          await expect(
            page.getByText(
              "Current spam classification refreshed. Review it before choosing again.",
              { exact: true },
            ),
          ).toBeVisible();
          expect(writes).toBe(1);
          expect(reads).toBeGreaterThanOrEqual(1);
        } finally {
          if (handled) await completed;
          await page.unroute(pattern);
          page.off("request", observe);
        }
        if (routeError) throw routeError;
        const message = await owned(protonId);
        expect(message.folder).toBe("inbox");
        expect(message.spamSource).toBe("manual");
        expect(message.spamRevision).toBe(1);
        await expect(spamButton("Mark as spam")).toBeVisible();
      },
    );

    await step(
      "dark-mode reload retains the reviewed verdict with readable controls within the viewport",
      async () => {
        await page.emulateMedia({ colorScheme: "dark" });
        expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(
          true,
        );
        await page.goto(`/app?mail=${encodeURIComponent(protonId)}`);
        await expect(page.getByRole("heading", { name: protonSubject, exact: true })).toBeVisible();
        await expect(spamButton("Mark as spam")).toBeEnabled();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        note(
          "Disposable owned EML/Proton imports and one controlled lost HTTP response only. Forged MIME spam headers supplied no authority; historical import provenance is not live provider verification. No real mail was sent or deleted.",
        );
      },
    );
  },
});
