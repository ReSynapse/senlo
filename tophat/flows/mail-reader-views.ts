import { createHash, randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";

const NEWSLETTER = "In praise of boring databases";

function eml(lines: string[]) {
  return Buffer.from([...lines, ""].join("\r\n"));
}

const messages = [
  {
    file: "newsletter.eml",
    receivedAt: "2026-10-31T07:00:00.000Z",
    bytes: eml([
      "From: The Slow Stack <issues@slowstack.example>",
      "To: archive@example.test",
      `Subject: ${NEWSLETTER}`,
      "Date: Sat, 31 Oct 2026 07:00:00 +0000",
      "Message-ID: <issue-42@slowstack.example>",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<table width="100%" style="background:#f3efe7"><tr><td align="center" style="padding:24px">',
      '<table width="560" style="background:#fffdf8;border-radius:6px"><tr><td style="padding:0">',
      '<img src="https://images.example/issue-42.svg" alt="Issue 42 artwork" width="560" height="180" style="display:block;width:100%;height:auto">',
      '</td></tr><tr><td style="padding:24px 28px;font:16px/1.6 Georgia,serif;color:#2a2620">',
      `<h1 style="font:700 26px/1.2 Georgia,serif;margin:0 0 12px">${NEWSLETTER}</h1>`,
      "<p>Why SQLite keeps winning, and a field guide to expand-then-contract migrations.</p>",
      '<p style="font:12px Helvetica,Arial,sans-serif;color:#9a9286">You subscribed at slowstack.example.</p>',
      "</td></tr></table></td></tr></table>",
    ]),
  },
];

const DIGEST = "Field notes digest";
const DIGEST_REPLY = `Re: ${DIGEST}`;
// A designed issue laid out at 620px: wider than an earlier turn's 560px frame, narrower
// than the page view's column (AF-106 review).
messages.push(
  {
    file: "digest.eml",
    receivedAt: "2026-10-30T07:00:00.000Z",
    bytes: eml([
      "From: The Slow Stack <issues@slowstack.example>",
      "To: archive@example.test",
      `Subject: ${DIGEST}`,
      "Date: Fri, 30 Oct 2026 07:00:00 +0000",
      "Message-ID: <digest-7@slowstack.example>",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<table width="620" style="background:#fffdf8"><tr><td style="padding:24px 28px;font:16px/1.6 Georgia,serif;color:#2a2620">',
      `<h1 style="font:700 26px/1.2 Georgia,serif;margin:0 0 12px">${DIGEST}</h1>`,
      "<p>Seven field notes on running SQLite in production, one per weekday and two for the weekend.</p>",
      "</td></tr></table>",
    ]),
  },
  {
    file: "digest-reply.eml",
    receivedAt: "2026-10-30T09:00:00.000Z",
    bytes: eml([
      "From: The Slow Stack <issues@slowstack.example>",
      "To: archive@example.test",
      `Subject: ${DIGEST_REPLY}`,
      "Date: Fri, 30 Oct 2026 09:00:00 +0000",
      "Message-ID: <digest-7-fix@slowstack.example>",
      "In-Reply-To: <digest-7@slowstack.example>",
      "References: <digest-7@slowstack.example>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "A correction: note four should read WAL mode, not journal mode.",
    ]),
  },
);

const ARTWORK = `<svg xmlns="http://www.w3.org/2000/svg" width="560" height="180" viewBox="0 0 560 180"><rect width="560" height="180" fill="#a0522d"/><circle cx="460" cy="90" r="60" fill="#f3efe7" opacity=".35"/><text x="28" y="110" font-family="Georgia" font-size="40" fill="#fffdf8">Issue 42</text></svg>`;

async function importMessages(page: Page) {
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const { mailboxes } = await (await page.request.get("/api/mailboxes")).json();
  const jobId = randomUUID();
  const created = await page.request.post("/api/mail-imports", {
    data: {
      id: jobId,
      mailboxId: mailboxes[0].id,
      name: "Reader views fixture",
      source: "eml",
      expectedCount: messages.length,
      metadata: "{}",
    },
  });
  expect(created.status()).toBe(200);
  const registered = await page.request.post(`/api/mail-imports/${jobId}/entries`, {
    data: {
      entries: messages.map((message) => ({
        sourceKey: hash(Buffer.from(message.file)),
        filename: message.file,
        sha256: hash(message.bytes),
        size: message.bytes.length,
        metadata: "{}",
        folder: "inbox",
        originFolder: "inbox",
        receivedAt: message.receivedAt,
        unread: true,
        starred: false,
        labels: [],
      })),
    },
  });
  expect(registered.status()).toBe(200);
  const { entries } = (await registered.json()) as { entries: { id: string; filename: string }[] };
  for (const entry of entries) {
    const message = messages.find((candidate) => candidate.file === entry.filename)!;
    const stored = await page.request.put(
      `/api/mail-imports/${jobId}/entries/${entry.id}/content`,
      { data: message.bytes, headers: { "content-type": "application/octet-stream" } },
    );
    expect(stored.status()).toBe(200);
  }
  const finished = await page.request.post(`/api/mail-imports/${jobId}/complete`, { data: {} });
  expect((await finished.json()).reconciled).toBe(true);
}

export default defineFlow({
  name: "mail-reader-views",
  description:
    "A newsletter filed under Updates opens as the sender's page, scaled to the reader, with images hidden until Show images; switching Updates to Chat shows it as a chat turn. Mail from a verified sender shows its images without asking.",
  async run({ page, step, uniqueEmail, note }) {
    const imageRequests: string[] = [];
    await page.context().route("https://images.example/**", async (route) => {
      imageRequests.push(route.request().url());
      await route.fulfill({ contentType: "image/svg+xml", body: ARTWORK });
    });
    const article = page.locator("article.message-article");
    let digestReplyId = "";
    const open = (subject: string) =>
      page.getByRole("button", { name: `Read ${subject}`, exact: true }).click();

    await step("an imported newsletter is filed under Updates", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Reader views");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("views"));
      await page.getByLabel("Password", { exact: true }).fill("reader-views-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      await importMessages(page);
      const { messages: inbox } = (await (
        await page.request.get("/api/mail?folder=inbox")
      ).json()) as { messages: { id: string; subject: string }[] };
      const { categories } = (await (await page.request.get("/api/categories")).json()) as {
        categories: { id: string; name: string; view: string }[];
      };
      const updates = categories.find((category) => category.name === "Updates")!;
      expect(updates.view).toBe("page");
      for (const subject of [NEWSLETTER, DIGEST, DIGEST_REPLY]) {
        const mail = inbox.find((message) => message.subject === subject);
        if (!mail) continue;
        expect(
          (
            await page.request.patch(`/api/mail/${mail.id}`, {
              data: { categoryId: updates.id },
            })
          ).status(),
        ).toBe(200);
      }
      digestReplyId = inbox.find((message) => message.subject === DIGEST_REPLY)?.id ?? "";
      await page.reload();
      await expect(
        page.getByRole("button", { name: `Read ${NEWSLETTER}`, exact: true }),
      ).toContainText("Updates");
    });

    await step("a newsletter in Updates opens as a page with images hidden", async () => {
      await open(NEWSLETTER);
      await expect(article).toHaveClass(/view-page/);
      const frame = page.frameLocator(`iframe[title="Message: ${NEWSLETTER}"]`);
      await expect(frame.getByRole("heading", { name: NEWSLETTER })).toBeVisible();
      await expect(
        page.getByText("Images are hidden. Showing them tells the sender you opened this."),
      ).toBeVisible();
      expect(imageRequests).toEqual([]);
    });

    await step("Show images loads the newsletter's pictures", async () => {
      await page.getByRole("button", { name: "Show images", exact: true }).click();
      const frame = page.frameLocator(`iframe[title="Message: ${NEWSLETTER}"]`);
      const artwork = frame.getByRole("img", { name: "Issue 42 artwork" });
      // The notice leaves once the reloaded document is in; reading the image
      // before then races the navigation.
      await expect(page.getByText("Images are hidden.", { exact: false })).toHaveCount(0);
      await expect
        .poll(() => artwork.evaluate((img: HTMLImageElement) => img.naturalWidth).catch(() => 0))
        .toBeGreaterThan(0);
      expect(imageRequests).toEqual(["https://images.example/issue-42.svg"]);
      // The 560px layout scales to the reader instead of clipping its right edge.
      await expect
        .poll(() =>
          frame.locator("html").evaluate((root) => root.scrollWidth <= root.clientWidth + 1),
        )
        .toBe(true);
    });

    await step("on a wide reader the page grows to fill its column", async () => {
      // The owner's report (AF-106): a 600px newsletter on a wide screen sat between empty
      // sides. The opened page now grows as a whole, up to 1.25x, its layout unchanged.
      const viewport = page.viewportSize()!;
      if (viewport.width <= 760) {
        note("Phones give the page the whole width already; nothing to grow.");
        return;
      }
      // Opened on the wide screen: at 1280px the column is narrower than the issue, so
      // its layout already flowed to fit (step above).
      await page.setViewportSize({ width: 1600, height: viewport.height });
      await page.reload();
      const iframe = page.locator(`iframe[title="Message: ${NEWSLETTER}"]`);
      const frame = page.frameLocator(`iframe[title="Message: ${NEWSLETTER}"]`);
      await expect(frame.getByRole("heading", { name: NEWSLETTER })).toBeVisible();
      await expect
        .poll(() => frame.locator("html").evaluate((root) => Number(root.style.zoom) || 1))
        .toBeGreaterThan(1);
      // About 620px laid out, so wider than its own width but never past the column.
      const width = await iframe.evaluate((element) => element.getBoundingClientRect().width);
      expect(width).toBeGreaterThan(680);
      expect(width).toBeLessThanOrEqual(808);
      await expect(frame.locator("html[data-senlo-reflowed]")).toHaveCount(0);
      await expect(frame.getByRole("heading", { name: NEWSLETTER })).toBeInViewport();
      await page.setViewportSize(viewport);
    });

    await step("an earlier designed turn keeps to its frame on a wide page", async () => {
      // AF-106 review: an earlier turn's frame is capped at 560px even when the page view's
      // column is wider. A 620px issue there flows to the frame instead of scrolling sideways.
      const viewport = page.viewportSize()!;
      if (viewport.width > 760)
        await page.setViewportSize({ width: 1600, height: viewport.height });
      expect(digestReplyId).not.toBe("");
      await page.goto(`/app?mail=${encodeURIComponent(digestReplyId)}`);
      await expect(article).toHaveClass(/view-page/);
      const turn = page.locator("details.conversation-message").first();
      await turn.locator("summary").click();
      const iframe = turn.locator(`iframe[title="Message: ${DIGEST}"]`);
      const frame = turn.frameLocator(`iframe[title="Message: ${DIGEST}"]`);
      await expect(frame.getByRole("heading", { name: DIGEST })).toBeVisible();
      await expect
        .poll(() =>
          frame.locator("html").evaluate((root) => root.scrollWidth <= root.clientWidth + 1),
        )
        .toBe(true);
      const width = await iframe.evaluate((element) => element.getBoundingClientRect().width);
      expect(width).toBeLessThanOrEqual(561);
      await page.setViewportSize(viewport);
    });

    await step(
      "switching Updates to chat shows the newsletter as one turn of the conversation",
      async () => {
        await page.getByRole("button", { name: "Manage categories", exact: true }).click();
        const row = page.getByRole("listitem").filter({
          has: page.getByRole("button", { name: "Edit category Updates", exact: true }),
        });
        await expect(row.getByText("Opens as page", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Edit category Updates", exact: true }).click();
        await page.getByRole("radio", { name: /^Chat/ }).check();
        await page.getByRole("button", { name: "Save changes", exact: true }).click();
        await expect(row.getByText("Opens as chat", { exact: true })).toBeVisible();
        // A designed newsletter in chat takes the reading column, widened as in page view,
        // instead of a phone's width: on a wide screen its 560px layout fits whole at its
        // own width, never reflowed to a bubble (ADR 0260, amended for AF-106). Open it on
        // a wide screen so its first measurement already sees the widened column.
        const viewport = page.viewportSize()!;
        const wide = viewport.width > 760;
        if (wide) await page.setViewportSize({ width: 1600, height: viewport.height });
        await page.getByRole("button", { name: "Inbox", exact: true }).first().click();
        await open(NEWSLETTER);
        await expect(article).toHaveClass(/view-chat/);
        await expect(
          page
            .frameLocator(`iframe[title="Message: ${NEWSLETTER}"]`)
            .getByRole("heading", { name: NEWSLETTER }),
        ).toBeVisible();
        if (wide) {
          await expect
            .poll(() =>
              page
                .locator(`iframe[title="Message: ${NEWSLETTER}"]`)
                .evaluate((frame) => frame.getBoundingClientRect().width),
            )
            .toBeGreaterThan(561);
          await expect(
            page
              .frameLocator(`iframe[title="Message: ${NEWSLETTER}"]`)
              .locator("html[data-senlo-reflowed]"),
          ).toHaveCount(0);
          await page.setViewportSize(viewport);
        }
      },
    );

    await step(
      "a verified sender's mail opens with its images; its tracking pixel never loads",
      async () => {
        const { mailboxes } = await (await page.request.get("/api/mailboxes")).json();
        const arrived = await page.request.post(createForwardingPreview.path, {
          data: { mailboxId: mailboxes[0].id, mode: "held", spam: "verified", html: true },
        });
        expect(arrived.status()).toBe(200);
        const { mailId } = createForwardingPreview.response.parse(await arrived.json());
        await page.goto(`/app?mail=${encodeURIComponent(mailId)}`);
        const frame = page.frameLocator('iframe[title="Message: Verified sender rehearsal"]');
        await expect(frame.getByRole("heading", { name: "Rehearsal artwork" })).toBeVisible();
        const artwork = frame.getByRole("img", { name: "Rehearsal artwork" });
        await expect
          .poll(() => artwork.evaluate((img: HTMLImageElement) => img.naturalWidth).catch(() => 0))
          .toBeGreaterThan(0);
        await expect(page.getByText("Images are hidden.", { exact: false })).toHaveCount(0);
        expect(imageRequests).toContain("https://images.example/rehearsal.svg");
        expect(imageRequests.filter((url) => url.includes("open-pixel"))).toEqual([]);
      },
    );

    note(
      "Synthetic newsletter imported through the owned journal. images.example is answered by a Playwright route, so the newsletter's only image request is the one made after Show images. The verified arrival is the development forwarding fixture with Cloudflare's DMARC pass header.",
    );
  },
});
