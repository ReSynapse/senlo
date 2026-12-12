import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

const TEXT_SUBJECT = "Re: Tuesday plans";
const HTML_SUBJECT = "Re: Friday notes";
const MARKDOWN_SUBJECT = "The summer garden";

/** Two replies that quote earlier mail at the end (one plain text, one Gmail HTML) and a
 * newsletter whose only part is plain text written in Markdown. */
function replies() {
  const head = (subject: string, id: string) => [
    "From: Nina Patel <nina@example.test>",
    "To: me@example.test",
    `Subject: ${subject}`,
    "Date: Mon, 01 Jan 2024 09:30:00 +0000",
    `Message-ID: <${id}@example.test>`,
    "MIME-Version: 1.0",
  ];
  const text = Buffer.from(
    [
      ...head(TEXT_SUBJECT, "gaps-text"),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Tuesday works for me.",
      "",
      "On Sun, 31 Dec 2023 at 18:00, Me <me@example.test> wrote:",
      "> Shall we meet on Tuesday?",
      "> QUOTED-TEXT-ONLY",
      "",
    ].join("\r\n"),
  );
  const html = Buffer.from(
    [
      ...head(HTML_SUBJECT, "gaps-html"),
      'Content-Type: multipart/alternative; boundary="quote"',
      "",
      "--quote",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Friday is fine.",
      "",
      "--quote",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<div dir="ltr">Friday is fine.</div><br><div class="gmail_quote"><div class="gmail_attr">On Sun, Dec 31, 2023 at 6:00 PM Me &lt;me@example.test&gt; wrote:<br></div><blockquote class="gmail_quote"><p>Can we go over the notes on Friday?</p><p>QUOTED-HTML-ONLY</p><p>Line</p><p>Line</p><p>Line</p></blockquote></div>',
      "--quote--",
      "",
    ].join("\r\n"),
  );
  const markdown = Buffer.from(
    [
      ...head(MARKDOWN_SUBJECT, "gaps-markdown"),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "----------",
      "Hey there,",
      "",
      "A small team can build a garden. **Who will keep it watered in summer?**",
      "",
      "Our latest conversation with [**Sam Rivera**]",
      "(https://example.com/sam), Coordinator at [**Greenhouse**](https://www.example.org/).",
      "",
      "",
      "## Elsewhere in this edition",
      "",
      "Read more at https://example.com/garden.",
      "",
      "---",
      "",
      "Funding news",
      "============",
      "",
      "Three seed rounds closed this week.",
      "",
    ].join("\r\n"),
  );
  return [text, html, markdown];
}

export default defineFlow({
  name: "mail-gaps-reader",
  description:
    "Quoted text at the end of a reply opens and closes behind a quiet ••• pill (plain text and HTML), a newsletter's Unsubscribe confirms and finishes one-click, and Empty spam confirms then deletes everything in Spam.",
  async run({ page, step, uniqueEmail }) {
    const row = (subject: string) =>
      page.getByRole("button", { name: `Read ${subject}`, exact: true });
    const toast = page.locator(".mail-toast");
    const folder = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      await page.locator("#mail-navigation").waitFor({ state: "attached" });
      if (await toggle.isVisible()) await toggle.click();
      await page
        .getByRole("navigation", { name: "Mail folders", exact: true })
        .getByRole("button", { name, exact: true })
        .click();
    };
    const back = async () => {
      const button = page.getByRole("button", { name: "Back to inbox" });
      if (await button.isVisible()) await button.click({ timeout: 2_000 }).catch(() => {});
    };
    const article = page.locator(".message-article");
    const pill = (name: "Show quoted text" | "Hide quoted text") =>
      article.getByRole("button", { name, exact: true });

    await step("sample mail and two quoting replies are in the inbox", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Gaps Reader");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("gaps-reader"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(row("Your week, in perspective")).toBeVisible({ timeout: 60_000 });
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      const box = (await boxes.json()).mailboxes[0];
      const originals = replies(),
        hash = (data: Buffer) => createHash("sha256").update(data).digest("hex"),
        job = randomUUID();
      expect(
        (
          await page.request.post("/api/mail-imports", {
            data: {
              id: job,
              mailboxId: box.id,
              name: "Quoted replies",
              source: "eml",
              expectedCount: originals.length,
              metadata: "{}",
            },
          })
        ).status(),
      ).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
        data: {
          entries: originals.map((original, at) => ({
            sourceKey: hash(Buffer.from(`gaps-${at}.eml`)),
            filename: `gaps-${at}.eml`,
            sha256: hash(original),
            size: original.length,
            metadata: "{}",
            folder: "inbox",
            originFolder: "inbox",
            receivedAt: `2024-01-01T0${at + 1}:30:00.000Z`,
            unread: true,
            starred: false,
            labels: [],
          })),
        },
      });
      expect(registered.status()).toBe(200);
      for (const entry of (await registered.json()).entries) {
        const at = Number(/gaps-(\d)\.eml/.exec(entry.filename)![1]);
        const uploaded = await page.request.put(
          `/api/mail-imports/${job}/entries/${entry.id}/content`,
          { data: originals[at], headers: { "content-type": "application/octet-stream" } },
        );
        expect(uploaded.status()).toBe(200);
      }
      expect(
        (await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} })).status(),
      ).toBe(200);
      await page.reload();
      await expect(row(TEXT_SUBJECT)).toBeVisible({ timeout: 30_000 });
    });

    await step(
      "a plain-text reply hides its quote behind ••• and shows it on request",
      async () => {
        await row(TEXT_SUBJECT).click();
        await expect(article.locator(".email-body")).toContainText("Tuesday works for me.");
        await expect(article.locator(".email-body")).not.toContainText("QUOTED-TEXT-ONLY");
        await expect(pill("Show quoted text")).toHaveAttribute("aria-expanded", "false");
        await pill("Show quoted text").click();
        await expect(article.locator(".email-body")).toContainText("QUOTED-TEXT-ONLY");
        await expect(pill("Hide quoted text")).toHaveAttribute("aria-expanded", "true");
      },
    );

    await step("the text quote folds away again", async () => {
      await pill("Hide quoted text").click();
      await expect(article.locator(".email-body")).not.toContainText("QUOTED-TEXT-ONLY");
      await expect(pill("Show quoted text")).toBeVisible();
      await back();
    });

    await step(
      "a plain-text newsletter shows its Markdown as bold text, links, headings and dividers",
      async () => {
        await row(MARKDOWN_SUBJECT).click();
        const body = article.locator(".email-body");
        await expect(body.locator("strong", { hasText: "Who will keep it watered" })).toBeVisible();
        await expect(body.getByRole("link", { name: "Sam Rivera", exact: true })).toHaveAttribute(
          "href",
          "https://example.com/sam",
        );
        await expect(body.getByRole("link", { name: "Greenhouse", exact: true })).toHaveAttribute(
          "target",
          "_blank",
        );
        await expect(
          body.getByRole("link", { name: "https://example.com/garden", exact: true }),
        ).toBeVisible();
        await expect(
          body.getByRole("heading", { name: "Elsewhere in this edition", exact: true }),
        ).toBeVisible();
        await expect(
          body.getByRole("heading", { name: "Funding news", exact: true }),
        ).toBeVisible();
        // The leading "----------" separates nothing and is dropped.
        await expect(body.locator("hr")).toHaveCount(1);
        for (const markup of ["**", "](", "##", "---", "==="]) {
          await expect(body).not.toContainText(markup);
        }
        await back();
      },
    );

    await step("an HTML reply shows its hidden quote and the frame grows to fit", async () => {
      await row(HTML_SUBJECT).click();
      const frame = article.locator(".email-frame");
      const body = page.frameLocator(".message-article .email-frame");
      await expect(body.getByText("Friday is fine.")).toBeVisible();
      await expect(body.locator("div.gmail_quote")).toBeHidden();
      await expect(pill("Show quoted text")).toHaveAttribute("aria-expanded", "false");
      const before = (await frame.boundingBox())!.height;
      await pill("Show quoted text").click();
      await expect(body.getByText("QUOTED-HTML-ONLY")).toBeVisible();
      await expect.poll(async () => (await frame.boundingBox())!.height).toBeGreaterThan(before);
      await expect(pill("Hide quoted text")).toHaveAttribute("aria-expanded", "true");
    });

    await step("the HTML quote hides again and the frame shrinks back", async () => {
      const frame = article.locator(".email-frame");
      const body = page.frameLocator(".message-article .email-frame");
      const open = (await frame.boundingBox())!.height;
      await pill("Hide quoted text").click();
      await expect(body.locator("div.gmail_quote")).toBeHidden();
      await expect.poll(async () => (await frame.boundingBox())!.height).toBeLessThan(open);
      await back();
    });

    await step("a newsletter's quiet Unsubscribe asks first", async () => {
      await folder("Inbox");
      await row("Your week, in perspective").click();
      const recipients = article.locator(".message-meta");
      await expect(
        recipients.getByRole("button", { name: "Unsubscribe", exact: true }),
      ).toBeVisible();
      await recipients.getByRole("button", { name: "Unsubscribe", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Unsubscribe from Linear?" });
      await expect(dialog).toContainText("Linear will be asked to stop sending mail here.");
    });

    await step("Cancel keeps the subscription; mail from a person has no Unsubscribe", async () => {
      const dialog = page.getByRole("dialog", { name: "Unsubscribe from Linear?" });
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await back();
      await row("A little space to think").click();
      await expect(
        article.locator(".message-meta").getByRole("button", { name: "Unsubscribe" }),
      ).toHaveCount(0);
      await back();
    });

    await step("confirming one-click unsubscribe reports it and settles the line", async () => {
      await row("Your week, in perspective").click();
      await article.getByRole("button", { name: "Unsubscribe", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Unsubscribe from Linear?" });
      await dialog.getByRole("button", { name: "Unsubscribe", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(toast).toContainText("Unsubscribed.");
      await expect(article.locator(".message-meta")).toContainText("Unsubscribed");
      await expect(article.getByRole("button", { name: "Unsubscribe", exact: true })).toHaveCount(
        0,
      );
      await back();
    });

    await step("Spam offers Empty spam once mail is there", async () => {
      for (const subject of ["Coffee next Thursday?", "Your week, in perspective"]) {
        await folder("Inbox");
        await row(subject).click();
        // Phones keep Mark as spam under More actions.
        const flame = page.getByRole("button", { name: "Mark as spam", exact: true });
        if (!(await flame.isVisible())) {
          await page.getByRole("button", { name: "More actions", exact: true }).click();
        }
        await page
          .locator(".reader-toolbar, .action-menu-panel:popover-open")
          .getByRole("button", { name: "Mark as spam", exact: true })
          .click();
        await expect(page.getByText("moved to Spam", { exact: false }).first()).toBeVisible();
        await back();
      }
      await folder("Spam");
      await expect(row("Coffee next Thursday?")).toBeVisible();
      await expect(page.getByRole("button", { name: "Empty spam", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Empty trash", exact: true })).toHaveCount(0);
    });

    await step("Empty spam asks before deleting", async () => {
      await page.getByRole("button", { name: "Empty spam", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Empty spam?" });
      await expect(dialog).toContainText("Everything in Spam and its files will be gone for good.");
    });

    await step("Keep messages leaves Spam; confirming deletes everything in it", async () => {
      const dialog = page.getByRole("dialog", { name: "Empty spam?" });
      await dialog.getByRole("button", { name: "Keep messages", exact: true }).click();
      await expect(row("Coffee next Thursday?")).toBeVisible();
      await page.getByRole("button", { name: "Empty spam", exact: true }).click();
      await dialog.getByRole("button", { name: "Empty spam", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(toast).toContainText("2 messages deleted forever.");
      await expect(page.getByRole("heading", { name: "No spam", exact: true })).toBeVisible();
      await expect(page.getByText("Messages marked as spam wait here for 30 days")).toBeVisible();
      await expect(page.getByRole("button", { name: "Empty spam", exact: true })).toHaveCount(0);
      // Inbox mail is untouched.
      await folder("Inbox");
      await expect(row("A little space to think")).toBeVisible();
    });
  },
});
