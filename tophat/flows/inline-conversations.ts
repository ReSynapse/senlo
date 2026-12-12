import { createHash, randomUUID } from "node:crypto";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "inline-conversations",
  description:
    "Keep reply-all in its group, fold quoted history, continue linked direct replies, preserve drafts across conversations and create a linked event inline.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("conversation-owner"),
      nina = uniqueEmail("nina"),
      maya = uniqueEmail("maya");
    let group = "",
      direct = "",
      owned = "";
    const editor = () => page.locator(".composition-pane");
    const folder = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    const selectConversation = async (id: string) => {
      const back = page.getByRole("button", { name: "Back to inbox", exact: true });
      if (await back.isVisible()) await back.click();
      await page.locator(`#message-${id}`).click();
    };
    const open = async (id: string) => {
      // The actual owned deep link also covers branches outside the current folder.
      await page.goto(`/app?mail=${encodeURIComponent(id)}`);
      await expect(editor().getByLabel("Message", { exact: true })).toBeVisible();
    };
    const fits = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    await step("owned group and direct emails retain their original ancestry", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Conversation review");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("conversation-review-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      await page.goto((await mailbox(email, "verify-email")).link);
      await expect(page).toHaveURL(/\/app/);
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      const box = (await boxes.json()).mailboxes[0];
      owned = box.address;
      const rootId = `<${randomUUID()}@example.test>`;
      const fixture = [
        {
          from: owned,
          to: nina,
          cc: maya,
          folder: "sent",
          id: rootId,
          parent: "",
          text: "Group original: can we meet on Tuesday?",
        },
        {
          from: maya,
          to: owned,
          cc: nina,
          folder: "inbox",
          id: `<${randomUUID()}@example.test>`,
          parent: rootId,
          text: "Group reply-all: Tuesday works for everyone.\n\nOn Mon, 1 Jan 2024 at 09:30, Owner wrote:\n> Group original: can we meet on Tuesday?\n",
          html: '<div>Group reply-all: Tuesday works for everyone.</div><div class="gmail_quote"><div class="gmail_attr">On Mon, 1 Jan 2024 at 09:30, Owner wrote:</div><blockquote class="gmail_quote">Group original: can we meet on Tuesday?</blockquote></div>',
        },
        {
          from: maya,
          to: owned,
          cc: "",
          folder: "inbox",
          id: `<${randomUUID()}@example.test>`,
          parent: rootId,
          text: "Direct reply: a separate note just for you.",
        },
      ];
      const originals = fixture.map((f, at) =>
        Buffer.from(
          [
            `From: ${f.from}`,
            `To: ${f.to}`,
            ...(f.cc ? [`Cc: ${f.cc}`] : []),
            "Subject: Tuesday planning",
            `Date: Mon, 01 Jan 2024 ${9 + at}:30:00 +0000`,
            `Message-ID: ${f.id}`,
            ...(f.parent ? [`In-Reply-To: ${f.parent}`, `References: ${f.parent}`] : []),
            ...("html" in f
              ? [
                  'Content-Type: multipart/alternative; boundary="quote"',
                  "",
                  "--quote",
                  "Content-Type: text/plain; charset=utf-8",
                  "",
                  f.text,
                  "--quote",
                  "Content-Type: text/html; charset=utf-8",
                  "",
                  f.html,
                  "--quote--",
                ]
              : ["Content-Type: text/plain; charset=utf-8", "", f.text]),
            "",
          ].join("\r\n"),
        ),
      );
      const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex"),
        job = randomUUID();
      expect(
        (
          await page.request.post("/api/mail-imports", {
            data: {
              id: job,
              mailboxId: box.id,
              name: "Conversation fixture",
              source: "eml",
              expectedCount: 3,
              metadata: "{}",
            },
          })
        ).status(),
      ).toBe(200);
      const registered = await page.request.post(`/api/mail-imports/${job}/entries`, {
        data: {
          entries: originals.map((original, at) => ({
            sourceKey: hash(Buffer.from(`conversation-${at}.eml`)),
            filename: `conversation-${at}.eml`,
            sha256: hash(original),
            size: original.length,
            metadata: "{}",
            folder: fixture[at]!.folder,
            originFolder: fixture[at]!.folder,
            receivedAt: `2024-01-01T${9 + at < 10 ? "0" : ""}${9 + at}:30:00.000Z`,
            unread: true,
            starred: false,
            labels: [],
          })),
        },
      });
      expect(registered.status()).toBe(200);
      const entries = (await registered.json()).entries;
      for (let at = 0; at < entries.length; at++) {
        const entry = entries.find(
          (entry: { filename: string }) => entry.filename === `conversation-${at}.eml`,
        );
        const uploaded = await page.request.put(
          `/api/mail-imports/${job}/entries/${entry.id}/content`,
          { data: originals[at], headers: { "content-type": "application/octet-stream" } },
        );
        expect(uploaded.status()).toBe(200);
        const id = (await uploaded.json()).entry.mailId;
        if (at === 1) group = id;
        if (at === 2) direct = id;
      }
      expect(
        (await page.request.post(`/api/mail-imports/${job}/complete`, { data: {} })).status(),
      ).toBe(200);
      await open(group);
    });
    await step("reply-all reads as one conversation with an inline composer", async () => {
      await expect(page.locator(".conversation-message")).toHaveCount(1);
      await page.locator(".conversation-message summary").click();
      await expect(page.locator(".conversation-scroll-area")).toContainText(
        "Group original: can we meet on Tuesday?",
      );
      await expect(page.locator(".conversation-scroll-area")).not.toContainText(
        "Direct reply: a separate note just for you.",
      );
      await expect(editor().getByRole("radio", { name: "Everyone", exact: true })).toBeChecked();
      await expect(editor().locator(".reply-recipient-summary")).toContainText(nina);
      await expect(editor().locator(".reply-recipient-summary")).toContainText(maya);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await fits();
    });
    await step("the reply hides the earlier mail it quotes", async () => {
      const body = page.frameLocator(".message-article > .email-frame");
      await expect(body.getByText("Group reply-all: Tuesday works for everyone.")).toBeVisible();
      await expect(body.locator("div.gmail_quote")).toBeHidden();
      // A quiet ••• pill can show the quote; it rests closed.
      await expect(
        page.locator(".message-article > button[aria-label='Show quoted text']"),
      ).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator(`#message-${group}`)).not.toContainText("wrote:");
      await expect(page.locator(".conversation-message summary").first()).not.toContainText(
        "wrote:",
      );
    });
    await step("an open reply is a short chat card with a light foot", async () => {
      const message = editor().getByLabel("Message", { exact: true });
      await message.focus();
      const send = editor().getByRole("button", { name: /^Send( message| to local outbox)$/ });
      await expect(send).toBeDisabled();
      // Two lines that grow with the text, a short Send and no browser or hint chatter.
      expect((await message.boundingBox())!.height).toBeLessThan(80);
      // "Send message" keeps its full name for assistive tech; the card shows "Send".
      expect((await send.locator(".send-label-rest").boundingBox())!.width).toBeLessThanOrEqual(1);
      await expect(editor().getByText("Write a message to send.")).toHaveClass(/sr-only/);
      await expect(editor().locator("#message-composition")).toHaveAttribute("novalidate", "");
      await message.pressSequentially("Line one");
      for (const line of ["Line two", "Line three", "Line four"]) {
        await message.press("Enter");
        await message.pressSequentially(line);
      }
      expect((await message.boundingBox())!.height).toBeGreaterThan(80);
      await expect(send).toBeEnabled();
      await message.press("ControlOrMeta+a");
      await message.press("Backspace");
      await expect(send).toBeDisabled();
    });
    await step("switching conversations saves and restores separate exact drafts", async () => {
      await editor().getByLabel("Message", { exact: true }).fill("My preserved group draft.");
      await selectConversation(direct);
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue("");
      await editor().getByLabel("Message", { exact: true }).fill("My preserved direct draft.");
      await selectConversation(group);
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue(
        "My preserved group draft.",
      );
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });
    await step("editing through Drafts updates the same conversation editor", async () => {
      await editor().getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(editor()).toBeHidden();
      const response = await page.request.get("/api/mail?folder=drafts");
      expect(response.status()).toBe(200);
      const saved = (await response.json()).messages.find(
        (row: { id: string; text: string }) => row.text === "My preserved group draft.",
      );
      expect(saved).toBeTruthy();
      await folder("Drafts");
      await page.locator(`#message-${saved.id}`).click();
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue(
        "My preserved group draft.",
      );
      // Finish loading this draft's ancestry before controlling its next refresh.
      await expect(page.locator(".conversation-message")).toHaveCount(2);
      await editor()
        .getByLabel("Message", { exact: true })
        .fill("Edited group draft through Drafts.");
      // Deliver the real thread refresh only after the accepted save closes its editor.
      const refreshPattern = "**/api/mail/conversation-descriptors";
      let releaseRefresh = () => {};
      const released = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const heldRoutes: Promise<void>[] = [];
      const routeErrors: unknown[] = [];
      await page.route(
        refreshPattern,
        (route) => {
          const held = (async () => {
            const response = await route.fetch();
            await released;
            await route.fulfill({ response });
          })().catch((error: unknown) => {
            routeErrors.push(error);
          });
          heldRoutes.push(held);
          return held;
        },
        { times: 1 },
      );
      const refreshed = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/mail/conversation-descriptors",
      );
      const savedResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname === `/api/mail/drafts/${saved.id}`,
      );
      // Observe rejection immediately; the original promises still must succeed below.
      void refreshed.catch(() => undefined);
      void savedResponse.catch(() => undefined);
      try {
        await editor().getByRole("button", { name: "Save draft", exact: true }).click();
        expect((await savedResponse).status()).toBe(200);
        await expect(editor()).toBeHidden();
        releaseRefresh();
        const completedRefresh = await refreshed;
        expect(completedRefresh.status()).toBe(200);
        expect(await completedRefresh.finished()).toBeNull();
      } finally {
        releaseRefresh();
        // Finish the owned route before unregistering it, including on assertion failure.
        await Promise.all(heldRoutes);
        await page.unroute(refreshPattern);
        await refreshed.catch(() => undefined);
        await savedResponse.catch(() => undefined);
      }
      expect(routeErrors).toEqual([]);
    });
    await step("a refreshed saved draft stays closed until explicitly reopened", async () => {
      await expect(editor()).toBeHidden();
      await page.getByRole("button", { name: "Edit draft", exact: true }).click();
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue(
        "Edited group draft through Drafts.",
      );
      await folder("Inbox");
      await selectConversation(group);
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue(
        "Edited group draft through Drafts.",
      );
    });
    await step("a captured group reply stays in the group timeline", async () => {
      await editor().getByRole("button", { name: "Send to local outbox", exact: true }).click();
      expect((await mailbox(maya, undefined, { requireLink: false })).text).toContain(
        "Edited group draft through Drafts.",
      );
      await expect(
        page.locator(".email-body").filter({ hasText: "Edited group draft through Drafts." }),
      ).toBeVisible();
      await expect(page.locator(".conversation-message")).toHaveCount(2);
    });
    await step(
      "a single-person reply continues the direct branch without restoring CCs",
      async () => {
        await open(group);
        await editor()
          .getByRole("radio", { name: `Only ${maya}`, exact: true })
          .check();
        // The resting reply bar stays one line; the notice appears once you write.
        await expect(editor().locator(".branch-notice")).toHaveCount(0);
        await editor().getByLabel("Message", { exact: true }).fill("A captured direct followup.");
        await expect(editor().locator(".branch-notice")).toContainText("direct conversation");
        await editor().getByRole("button", { name: "Send to local outbox", exact: true }).click();
        await expect(
          page.locator(".email-body").filter({ hasText: "A captured direct followup." }),
        ).toBeVisible();
        expect((await mailbox(maya, undefined, { requireLink: false })).text).toContain(
          "A captured direct followup.",
        );
        await expect(
          page.getByRole("button", { name: "From group conversation", exact: true }),
        ).toBeVisible();
        await expect(page.locator(".conversation-message")).toHaveCount(1);
        // Within the direct branch both audiences are the same person, so no choice is offered.
        await expect(editor().getByRole("group", { name: "Reply to", exact: true })).toHaveCount(0);
        // The untouched reply rests as a one-line bar; focusing its text opens the editor.
        await expect(editor().locator(".composition-envelope > summary")).toBeHidden();
        await editor().getByLabel("Message", { exact: true }).focus();
        await editor().locator(".composition-envelope > summary").click();
        await expect(editor().getByLabel("CC", { exact: true })).toHaveValue("");
        await expect(editor().getByLabel("To", { exact: true })).toHaveValue(maya);
        await expect(editor().locator(".reply-recipient-summary")).not.toContainText(nina);
      },
    );
    await step("linked calendar creation stays inline and preserves its source", async () => {
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Create event", exact: true }).click();
      const event = page.getByRole("region", { name: "Create event", exact: true });
      await expect(event).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await event.getByLabel("Event title", { exact: true }).fill("Tuesday planning review");
      await event.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(event).toBeHidden();
      await expect(page.getByRole("button", { name: /Tuesday planning review/ })).toBeVisible();
    });
    await step("the dark conversation keeps its inline reply within the viewport", async () => {
      await page.emulateMedia({ colorScheme: "dark" });
      await fits();
      await expect(editor().getByLabel("Message", { exact: true })).toBeVisible();
    });
    await step("a new message uses an inline canvas within the viewport", async () => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Compose", exact: true }).click();
      await expect(page.getByRole("region", { name: "New message", exact: true })).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await editor().getByLabel("To", { exact: true }).fill(nina);
      await editor().getByLabel("Subject", { exact: true }).fill("A new conversation");
      await editor().getByLabel("Message", { exact: true }).fill("A separate inline canvas.");
      await fits();
      note(
        `Local imported group/direct history, captured delivery and local event only. Owned sender: ${owned}; no hosted provider or invitation delivery checked.`,
      );
    });
    await step("Compose resumes the unfinished message after visiting Agents", async () => {
      await openSetting(page, "Agents");
      await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Inbox", exact: true }).click();
      // Leaving the mailbox parks the unfinished message; Compose brings it back.
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Compose", exact: true }).click();
      await expect(editor().getByLabel("Message", { exact: true })).toHaveValue(
        "A separate inline canvas.",
      );
      await expect(editor().getByLabel("To", { exact: true })).toHaveValue(nina);
      await expect(editor().getByLabel("Subject", { exact: true })).toHaveValue(
        "A new conversation",
      );
      await fits();
    });
  },
});
