import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "hostile-mail",
  description:
    "An imported hostile HTML message renders in a sandboxed frame: no script, tracking or frame request leaves the browser, a deceptive link warns before opening without keeping its destination in the address bar, and a disguised file saves under its real extension.",
  async run({ page, step, uniqueEmail, note }) {
    const subject = "Your statement is ready";
    const disguised = "invoice‮fdp.exe";
    const html = [
      "<html><head><style>body{background:url(https://tracker.example/css.gif)}</style>",
      "<script>fetch('https://tracker.example/js')</script></head>",
      '<body onload="alert(1)"><p>Sign in at <a href="https://evil.example/login">https://bank.example/login</a></p>',
      '<p><a href="//evil.example/relative" target="_blank" rel="opener">https://bank.example/relative</a></p>',
      '<p><a href="ht&#x09;tps://evil.example/encoded" title="quoted > text" rel="opener">https://bank.example/encoded</a></p>',
      '<meta http-equiv="re&#102;resh" content="0;url=https://evil.example/refresh">',
      '<p>&lt;a href="//evil.example/text" rel="opener"&gt;Literal text&lt;/a&gt;</p>',
      '<img src="https://tracker.example/pixel.gif" width="1" height="1">',
      '<iframe src="https://evil.example/frame"></iframe>',
      "<p>Total due: 120 EUR</p></body></html>",
    ].join("\r\n");
    const original = Buffer.from(
      [
        "From: Billing <billing@example.test>",
        "To: archive@example.test",
        `Subject: ${subject}`,
        "Date: Mon, 01 Jan 2024 09:30:00 +0000",
        "Message-ID: <hostile-reader@example.test>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="hostile"',
        "",
        "--hostile",
        "Content-Type: text/html; charset=utf-8",
        "",
        html,
        "--hostile",
        "Content-Type: application/octet-stream",
        `Content-Disposition: attachment; filename*=utf-8''${encodeURIComponent(disguised)}`,
        "Content-Transfer-Encoding: base64",
        "",
        "TVo=",
        "--hostile--",
        "",
      ].join("\r\n"),
    );
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const remote: string[] = [];
    // The frame's policy refuses these loads before they leave the browser;
    // any response at all from these hosts would mean one got through.
    page.context().on("response", (response) => {
      const host = new URL(response.url()).hostname;
      if (host.endsWith("tracker.example") || host.endsWith("evil.example"))
        remote.push(response.url());
    });
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await step("an owned import stores a hostile HTML message", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Hostile mail reader");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("hostile"));
      await page.getByLabel("Password", { exact: true }).fill("hostile-reader-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      const { mailboxes } = await (await page.request.get("/api/mailboxes")).json();
      const jobId = randomUUID();
      expect(
        (
          await page.request.post("/api/mail-imports", {
            data: {
              id: jobId,
              mailboxId: mailboxes[0].id,
              name: "Hostile reader fixture",
              source: "eml",
              expectedCount: 1,
              metadata: "{}",
            },
          })
        ).status(),
      ).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${jobId}/entries`, {
        data: {
          entries: [
            {
              sourceKey: hash(Buffer.from("hostile.eml")),
              filename: "hostile.eml",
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
      const { entries } = await registered.json();
      expect(
        (
          await page.request.put(`/api/mail-imports/${jobId}/entries/${entries[0].id}/content`, {
            data: original,
            headers: { "content-type": "application/octet-stream" },
          })
        ).status(),
      ).toBe(200);
      const finished = await page.request.post(`/api/mail-imports/${jobId}/complete`, { data: {} });
      expect((await finished.json()).reconciled).toBe(true);
      await page.reload();
      await expect(
        page.getByRole("button", { name: `Read ${subject}`, exact: true }),
      ).toBeVisible();
    });
    await step("the reader renders the HTML inert and warns before a deceptive link", async () => {
      await page.getByRole("button", { name: `Read ${subject}`, exact: true }).click();
      const frame = page.frameLocator(`iframe[title="Message: ${subject}"]`);
      await expect(frame.getByText("Total due: 120 EUR")).toBeVisible();
      await expect(
        page.getByText("Images are hidden. Showing them tells the sender you opened this."),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Show images", exact: true })).toBeVisible();
      await expect(frame.locator("script, iframe, base")).toHaveCount(0);
      const link = frame.getByRole("link", { name: "https://bank.example/login" });
      await expect(link).toHaveAttribute("title", "https://evil.example/login");
      // The destination rides in the fragment, which no server or log receives.
      await expect(link).toHaveAttribute("href", /^\/link#url=/);
      await expect(link).toHaveAttribute("target", "_blank");
      const opened = page.waitForEvent("popup");
      await link.click();
      const check = await opened;
      await expect(check.getByRole("alert")).toContainText(
        "The message showed bank.example, but this link opens evil.example.",
      );
      await expect(
        check.getByRole("link", { name: "Open evil.example", exact: true }),
      ).toHaveAttribute("href", "https://evil.example/login");
      expect(await check.evaluate(() => window.opener === null)).toBe(true);
      // The page then drops the destination from the address bar and history.
      await expect(check).toHaveURL((url) => url.pathname === "/link" && !url.search && !url.hash);
      // Links rendered before the change carried the destination in the query.
      await check.goto(
        new URL(
          "/link?" +
            new URLSearchParams({ url: "https://evil.example/legacy", shown: "bank.example" }),
          check.url(),
        ).href,
      );
      await expect(check.getByRole("alert")).toContainText(
        "The message showed bank.example, but this link opens evil.example.",
      );
      await expect(check).toHaveURL((url) => url.pathname === "/link" && !url.search);
      await check.close();
      for (const ending of ["relative", "encoded"]) {
        const variant = frame.getByRole("link", { name: `https://bank.example/${ending}` });
        await expect(variant).toHaveAttribute("target", "_blank");
        await expect(variant).toHaveAttribute("rel", "noopener noreferrer");
        const openedVariant = page.waitForEvent("popup");
        await variant.click();
        const variantCheck = await openedVariant;
        await expect(variantCheck.getByRole("alert")).toContainText("this link opens evil.example");
        expect(await variantCheck.evaluate(() => window.opener === null)).toBe(true);
        await variantCheck.close();
      }
      await expect(frame.locator("meta[http-equiv], base")).toHaveCount(0);
    });
    await step("a disguised file name shows and saves with its real extension", async () => {
      // Received files stay folded until the reader opens them.
      await page
        .getByRole("region", { name: "Message attachments", exact: true })
        .locator("summary")
        .click();
      const button = page.getByRole("button", { name: "Download invoicefdp.exe", exact: true });
      await expect(button).toBeVisible();
      const download = page.waitForEvent("download");
      await button.click();
      expect((await download).suggestedFilename()).toBe("invoicefdp.exe");
      expect(remote).toEqual([]);
      expect(dialogs).toEqual([]);
    });
    note(
      "Synthetic hostile MIME imported through the local owned HTTP journal. The reader frame is served with its own sandbox CSP by the Worker, so the dev server enforces it too. No request reached tracker.example or evil.example and no dialog opened.",
    );
  },
});
