import { createHash, randomUUID } from "node:crypto";
import { expect } from "../lib/expect.ts";
import type { Page } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

const SUBJECT = "Roadmap review";
const DIGEST = "Your weekly digest";

const simpleHtml =
  '<div dir="ltr">Hi,<br><br>Quick one: can you confirm the <b>invoice address</b>? ' +
  '<span style="background-color:#e6f4ea;color:#137333;padding:2px 6px">Urgent</span><br>' +
  '<span style="color:#000000">Text the sender made black.</span>' +
  Array.from({ length: 14 }, (_, i) => `<br>Point ${i + 1} for the call.`).join("") +
  '<br><br>-- <br>Nina Patel<br><a href="https://example.test/">https://example.test/</a>' +
  "</div>" +
  // Apple Mail quotes my mail, signature logo on its painted tile included, in Dutch.
  '<div dir="ltr"><br><blockquote type="cite">Op 1 jan 2024 om 13:30 heeft Alex het volgende ' +
  "geschreven:<br><br></blockquote></div>" +
  '<blockquote type="cite"><div style="white-space:pre-wrap">Earlier text quoted here.</div>' +
  '<table><tr><td width="64" height="64" bgcolor="#101828" style="background-color:#101828">' +
  '<img alt="Signature logo" width="56"></td><td>Alex Example</td></tr></table></blockquote>';
const designedHtml =
  '<table width="600" align="center" style="background:#ffffff"><tr>' +
  '<td style="background:#1a73e8;color:#fff;padding:32px">Weekly digest</td></tr>' +
  Array.from(
    { length: 8 },
    (_, i) =>
      `<tr><td style="padding:24px">Story ${i + 1}. ${"Lorem ipsum dolor sit amet. ".repeat(12)}</td></tr>`,
  ).join("") +
  "</table>";

/** Imports a five-message thread (plain and simple HTML) and a designed newsletter. */
async function importFixture(page: Page, owned: string, mailboxId: string) {
  const ids = Array.from({ length: 6 }, () => `<${randomUUID()}@example.test>`);
  const long = Array.from(
    { length: 6 },
    (_, i) => `Paragraph ${i + 1}. The rollout can start once the copy is final.`,
  ).join("\n\n");
  const fixture = [
    {
      from: "Nina Patel <nina@example.test>",
      to: owned,
      folder: "inbox",
      text: "Could we look at the roadmap together this week?",
    },
    {
      from: owned,
      to: "nina@example.test",
      folder: "sent",
      text: "Sure, Thursday works.\n\n-- \nAlex Example\nexample.org",
    },
    { from: "Nina Patel <nina@example.test>", to: owned, folder: "inbox", text: long },
    {
      from: owned,
      to: "nina@example.test",
      folder: "sent",
      text: "Thanks, read it.\n\n1. Pricing first\n2. Then onboarding",
    },
    {
      from: "Nina Patel <nina@example.test>",
      to: owned,
      folder: "inbox",
      text: "Hi, quick one.",
      html: simpleHtml,
    },
    {
      from: "Weekly Digest <news@example.test>",
      to: owned,
      folder: "inbox",
      text: "Weekly digest",
      html: designedHtml,
      subject: DIGEST,
    },
  ];
  const originals = fixture.map((f, at) =>
    Buffer.from(
      [
        `From: ${f.from}`,
        `To: ${f.to}`,
        `Subject: ${f.subject ?? (at ? `Re: ${SUBJECT}` : SUBJECT)}`,
        `Date: Mon, 01 Jan 2024 ${10 + at}:30:00 +0000`,
        `Message-ID: ${ids[at]}`,
        ...(at > 0 && !f.subject
          ? [`In-Reply-To: ${ids[at - 1]}`, `References: ${ids.slice(0, at).join(" ")}`]
          : []),
        ...(f.html
          ? [
              'Content-Type: multipart/alternative; boundary="part"',
              "",
              "--part",
              "Content-Type: text/plain; charset=utf-8",
              "",
              f.text,
              "--part",
              "Content-Type: text/html; charset=utf-8",
              "",
              f.html,
              "--part--",
            ]
          : ["Content-Type: text/plain; charset=utf-8", "", f.text]),
        "",
      ].join("\r\n"),
    ),
  );
  const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const job = randomUUID();
  expect(
    (
      await page.request.post("/api/mail-imports", {
        data: {
          id: job,
          mailboxId,
          name: "Chat display",
          source: "eml",
          expectedCount: 6,
          metadata: "{}",
        },
      })
    ).status(),
  ).toBe(200);
  const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
    data: {
      entries: originals.map((original, at) => ({
        sourceKey: hash(Buffer.from(`chat-${at}.eml`)),
        filename: `chat-${at}.eml`,
        sha256: hash(original),
        size: original.length,
        metadata: "{}",
        folder: fixture[at]!.folder,
        originFolder: fixture[at]!.folder,
        receivedAt: `2024-01-01T${10 + at}:30:00.000Z`,
        unread: true,
        starred: false,
        labels: [],
      })),
    },
  });
  expect(registered.status()).toBe(200);
  const entries = (await registered.json()).entries as { id: string; filename: string }[];
  const mailIds: string[] = [];
  for (let at = 0; at < originals.length; at++) {
    const entry = entries.find((item) => item.filename === `chat-${at}.eml`)!;
    const uploaded = await page.request.put(
      `/api/mail-imports/${job}/entries/${entry.id}/content`,
      {
        data: originals[at],
        headers: { "content-type": "application/octet-stream" },
      },
    );
    expect(uploaded.status()).toBe(200);
    mailIds.push((await uploaded.json()).entry.mailId);
  }
  expect(
    (await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} })).status(),
  ).toBe(200);
  return mailIds;
}

export default defineFlow({
  name: "chat-display",
  description:
    "Simple HTML mail reads as a bubble in both themes and highlighted text stands out while a designed card floats on the reader at a readable size, a wheel over HTML mail scrolls the conversation, the open message lands with no earlier message sliced, an earlier message keeps the reply bar, and sender, text and reply share one column.",
  async run({ page, step, uniqueEmail, mailbox }) {
    const email = uniqueEmail("chat-display");
    let ids: string[] = [];
    const phone = () => page.viewportSize()!.width <= 760;
    const area = page.locator(".conversation-scroll-area");
    const latestFrame = page.locator(".message-article > .email-frame");
    const open = async (id: string) => {
      await page.goto(`/app?mail=${encodeURIComponent(id)}`);
      await expect(page.locator(".message-article")).toBeVisible();
    };

    await step("a thread with plain and HTML replies and a newsletter arrives", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Chat display");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("chat-display-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      await page.goto((await mailbox(email, "verify-email")).link);
      await expect(page).toHaveURL(/\/app/);
      // Production's edge appends its bot-detection and analytics scripts to every mail
      // document; they never run in the frame, but they follow the quoted history.
      await page.route(/\/api\/mail\/[^/]+\/html/, async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body:
            (await response.text()) +
            "<script>(function(){function c(){}c()})();</script>" +
            '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>',
        });
      });
      const box = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0];
      ids = await importFixture(page, box.address, box.id);
      await open(ids[4]!);
    });

    // Their bubble's colour as the reader resolves it in the current theme.
    const bubbleColor = () =>
      page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.background = "var(--color-bubble)";
        document.querySelector(".message-reader")!.insertAdjacentElement("beforeend", probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      });

    await step("a simple HTML reply reads as their bubble in the dark theme", async () => {
      await expect(latestFrame).toHaveClass(/is-adapted/);
      const bubble = await bubbleColor();
      expect(await latestFrame.evaluate((frame) => getComputedStyle(frame).backgroundColor)).toBe(
        bubble,
      );
      const frame = page.frameLocator(".message-article > .email-frame");
      // The sender's black text takes the bubble's light ink instead of vanishing.
      const ink = await frame
        .getByText("Text the sender made black.")
        .evaluate((span) => getComputedStyle(span).color);
      expect(ink).not.toBe("rgb(0, 0, 0)");
      // A small painted badge keeps its own colours inside the bubble.
      expect(
        await frame
          .getByText("Urgent")
          .evaluate((badge) => getComputedStyle(badge).backgroundColor),
      ).toBe("rgb(230, 244, 234)");
      // The quoted mail folds away with its Apple Mail attribution, painted tile and all.
      await expect(frame.getByText("Earlier text quoted here.")).toBeHidden();
      await expect(frame.getByText(/het volgende geschreven/)).toBeHidden();
      await expect(
        page.locator(".message-article > button[aria-label='Show quoted text']"),
      ).toBeVisible();
      // The signature reads as its own quieter block, without the "-- " line.
      const signature = frame.locator("[data-senlo-signature]");
      await expect(signature).toHaveText(/^Nina Patel\s*https:\/\/example\.test\/$/);
      await expect(frame.locator("body")).not.toContainText("--");
      expect(
        await signature.evaluate((block) => parseFloat(getComputedStyle(block).fontSize)),
      ).toBeLessThan(15);
      // The bubble hugs its text instead of spanning the column.
      const article = (await page.locator(".message-article > .sender-detail").boundingBox())!;
      expect((await latestFrame.boundingBox())!.width).toBeLessThan(article.width);
    });

    await step("highlighted text stands out in the dark theme", async () => {
      // WCAG relative luminance of an rgb() string, for contrast ratios.
      const contrast = (a: string, b: string) => {
        const luminance = (color: string) => {
          const [r, g, b] = color
            .match(/\d+/g)!
            .slice(0, 3)
            .map((part) => {
              const c = Number(part) / 255;
              return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (high! + 0.05) / (low! + 0.05);
      };
      const colors = await page.locator(".message-reader").evaluate((reader) => {
        const highlight = getComputedStyle(reader, "::selection");
        const probe = document.createElement("div");
        probe.style.background = "var(--color-surface)";
        reader.appendChild(probe);
        const surface = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { background: highlight.backgroundColor, ink: highlight.color, surface };
      });
      expect(contrast(colors.background, colors.surface)).toBeGreaterThanOrEqual(3);
      expect(contrast(colors.background, colors.ink)).toBeGreaterThanOrEqual(4.5);
    });

    await step("a wheel over HTML mail scrolls the conversation", async () => {
      // The frame is as tall as its document, so the mail never scrolls on its own.
      expect(
        await latestFrame.evaluate((frame: HTMLIFrameElement) => {
          const root = frame.contentDocument!.documentElement;
          return root.scrollHeight - frame.clientHeight;
        }),
      ).toBeLessThanOrEqual(0);
      // Before the fix the frame took the first wheel for its own 2px scroll. On a phone
      // the frame starts below the fold, so bring its top into view first.
      await area.evaluate((element) => (element.scrollTop = 0));
      const view = (await area.boundingBox())!;
      const top = (await latestFrame.boundingBox())!.y;
      if (top + 30 > view.y + view.height - 10)
        await area.evaluate((element, by) => (element.scrollTop += by), top - view.y - 60);
      const before = await area.evaluate((element) => element.scrollTop);
      const box = (await latestFrame.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 30);
      await page.mouse.wheel(0, 300);
      await expect
        .poll(() => area.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(before);
    });

    await step("my plain-text reply sets its signature apart without the -- line", async () => {
      await open(ids[1]!);
      const body = page.locator(".message-article .email-body").first();
      await expect(body).toBeVisible();
      const signature = body.locator(".email-signature");
      await expect(signature).toHaveText(/^Alex Example\s*example\.org$/);
      await expect(body).toContainText("Sure, Thursday works.");
      await expect(body).not.toContainText("--");
      const size = (selector: string) =>
        body
          .locator(selector)
          .first()
          .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
      expect(await size(".email-signature")).toBeLessThan(await size(":scope > .email-paragraph"));
      expect(
        await signature.evaluate((block) => parseFloat(getComputedStyle(block).borderTopWidth)),
      ).toBeGreaterThan(0);
    });

    await step("an earlier message keeps the reply bar for the conversation", async () => {
      await open(ids[2]!);
      const reply = page.locator(".reply-resting");
      await expect(reply).toBeVisible();
      await expect(reply).not.toHaveClass(/is-stale/);
      await expect(reply.getByLabel("Message", { exact: true })).toHaveAttribute(
        "aria-placeholder",
        "Reply to Nina…",
      );
    });

    await step("the open message lands with no earlier message sliced", async () => {
      await open(ids[4]!);
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      await page.waitForTimeout(300);
      const toolbar = (await page.locator(".reader-toolbar").boundingBox())!;
      const edge = toolbar.y + toolbar.height;
      for (const row of await page.locator(".conversation-message").all()) {
        const box = (await row.boundingBox())!;
        // Each earlier message is wholly under the toolbar or wholly in view.
        expect(box.y + box.height <= edge + 1 || box.y >= edge - 1).toBe(true);
      }
      // Collapsed rows are short: who, then the reply's own words, blocks kept apart.
      const preview = page.locator(".conversation-message .history-preview").last();
      await expect(preview).toContainText("You");
      await expect(preview).toContainText(
        "Thanks, read it. · 1. Pricing first · 2. Then onboarding",
      );
      // One line on a wide screen; up to two on a phone, where the row is narrow.
      expect((await preview.boundingBox())!.height).toBeLessThan(phone() ? 64 : 40);
      // Once the subject scrolls away on a wide screen, the toolbar names the conversation.
      if (!phone()) {
        await area.evaluate((element) => (element.scrollTop = element.scrollHeight));
        await expect(page.locator(".reader-toolbar.subject-away .reader-toolbar-title")).toHaveText(
          `Re: ${SUBJECT}`,
        );
      }
    });

    await step("sender, text and reply share one column", async () => {
      await open(ids[4]!);
      const sender = (await page.locator(".message-article > .sender-detail").boundingBox())!;
      const reply = (await page.locator(".reply-resting").boundingBox())!;
      const right = (box: { x: number; width: number }) => box.x + box.width;
      expect(Math.abs(right(reply) - right(sender))).toBeLessThanOrEqual(phone() ? 40 : 2);
      if (!phone()) expect(Math.abs(reply.x - sender.x)).toBeLessThanOrEqual(2);
      // Recipients, when there are any to show, sit under the name and address.
      const header = page.locator(".message-article > .sender-detail");
      const name = (await header.locator(".sender-name-line").boundingBox())!;
      const meta = await header.locator(".message-meta").boundingBox();
      if (meta) expect(meta.y).toBeGreaterThanOrEqual(name.y + name.height - 1);
    });

    await step("a designed newsletter floats as its own card, at a readable size", async () => {
      await open(ids[5]!);
      await expect(latestFrame).toHaveAttribute("style", /height: [1-9]/);
      await expect(latestFrame).not.toHaveClass(/is-adapted/);
      // The plain page around the sender's card takes the reader's colour.
      await expect(latestFrame).toHaveClass(/is-floating/);
      expect(
        await latestFrame.evaluate(
          (frame: HTMLIFrameElement) =>
            getComputedStyle(frame.contentDocument!.body).backgroundColor,
        ),
      ).toBe("rgba(0, 0, 0, 0)");
      if (phone()) {
        // A 600px layout flows to the phone's width instead of scaling its text down.
        expect(
          await latestFrame.evaluate(
            (frame: HTMLIFrameElement) => frame.contentDocument!.documentElement.style.zoom,
          ),
        ).toBe("");
      } else {
        // On a wide screen the card is never wider than the column or its own layout.
        expect((await latestFrame.boundingBox())!.width).toBeLessThanOrEqual(
          Math.max(
            601,
            (await page.locator(".message-article > .sender-detail").boundingBox())!.width,
          ),
        );
      }
      // In the dark theme its neutral page turns dark; the sender's blue header keeps its hue,
      // a step darker so it does not glare.
      await expect(latestFrame).toHaveClass(/is-toned/);
      const frame = page.frameLocator(".message-article > .email-frame");
      expect(
        await frame
          .locator("table")
          .first()
          .evaluate((table) => {
            const [r, g, b] = getComputedStyle(table).backgroundColor.match(/\d+/g)!.map(Number);
            return Math.max(r!, g!, b!);
          }),
      ).toBeLessThan(60);
      const [red, green, blue] = (
        await frame.getByText("Weekly digest").evaluate((cell) => {
          // The colour as painted: a canvas resolves color-mix() to plain channels.
          const context = document.createElement("canvas").getContext("2d")!;
          context.fillStyle = getComputedStyle(cell).backgroundColor;
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data];
        })
      ).map(Number);
      expect(blue! - Math.max(red!, green!)).toBeGreaterThan(60);
      expect(blue!).toBeLessThan(232);
      const chatWidth = (await latestFrame.boundingBox())!.width;
      const { categories } = (await (await page.request.get("/api/categories")).json()) as {
        categories: { id: string; name: string; view: string }[];
      };
      const updates = categories.find((category) => category.name === "Updates")!;
      expect(updates.view).toBe("page");
      await page.request.patch(`/api/mail/${ids[5]}`, { data: { categoryId: updates.id } });
      await open(ids[5]!);
      await expect(page.locator(".message-article")).toHaveClass(/view-page/);
      await expect(latestFrame).toHaveAttribute("style", /height: [1-9]/);
      expect((await latestFrame.boundingBox())!.width).toBeGreaterThanOrEqual(chatWidth - 1);
      // Unboxed: the card's page is the reader's own surface, with no ring of ours around it.
      await expect
        .poll(() =>
          frame
            .locator("table")
            .first()
            .evaluate((table) => getComputedStyle(table).backgroundColor),
        )
        .toBe("rgba(0, 0, 0, 0)");
      expect(await latestFrame.evaluate((element) => getComputedStyle(element).boxShadow)).toBe(
        "none",
      );
      // Page view: title, sender, mail and reply keep one left edge.
      if (!phone()) {
        const left = async (selector: string) => (await page.locator(selector).boundingBox())!.x;
        const sender = await left(".message-article > .sender-detail");
        expect(
          Math.abs((await left(".message-article > .subject-heading")) - sender),
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs((await left(".message-article > .email-frame")) - sender),
        ).toBeLessThanOrEqual(1);
        expect(Math.abs((await left(".reply-resting")) - sender)).toBeLessThanOrEqual(2);
      }
    });

    await step("the light theme gives the HTML reply the light bubble", async () => {
      await page.evaluate(() => localStorage.setItem("senlo:theme:v1", "light"));
      await open(ids[4]!);
      await expect(latestFrame).toHaveClass(/is-adapted/);
      const bubble = await bubbleColor();
      expect(await latestFrame.evaluate((frame) => getComputedStyle(frame).backgroundColor)).toBe(
        bubble,
      );
      await page.evaluate(() => localStorage.removeItem("senlo:theme:v1"));
    });
  },
});
