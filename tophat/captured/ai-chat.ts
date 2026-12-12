import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "ai-chat",
  description:
    "A member asks the captured stand-in about one picked message, sees what is sent, gets a text-only answer that loads nothing and saves it as a reply draft (ADR 0182); then searches their mail, reviews what was found before anything is sent, catches up on unread mail and summarizes a conversation in the reader.",
  async run({ page, step, uniqueEmail, mailbox }) {
    const email = uniqueEmail("ai-chat");
    const sent: { messages: { content: string }[]; mailIds: string[] }[] = [];
    const searched: { messages: { content: string }[] }[] = [];
    const summarized: { mailIds: string[] }[] = [];
    let imageRequests = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.hostname === "images.example.test") imageRequests++;
      if (request.method() === "POST" && url.pathname === "/api/chat/messages")
        sent.push(JSON.parse(request.postData()!));
      if (request.method() === "POST" && url.pathname === "/api/chat/searches")
        searched.push(JSON.parse(request.postData()!));
      if (request.method() === "POST" && url.pathname === "/api/chat/summaries")
        summarized.push(JSON.parse(request.postData()!));
    });
    let mailId = "",
      subject = "";

    await step("a verified member opens a message and chooses Ask about this", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Chat member");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("ai-chat-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      await page.goto((await mailbox(email, "verify-email")).link);
      const boxes = await page.request.get("/api/mailboxes");
      const box = (await boxes.json()).mailboxes[0].id as string;
      const fixture = await page.request.post("/api/dev/forwarding", {
        data: { mailboxId: box, mode: "held" },
      });
      expect(fixture.status()).toBe(200);
      mailId = (await fixture.json()).mailId;
      subject = (await (await page.request.get(`/api/mail/${mailId}`)).json()).message.subject;
      await page.goto(`/app?mail=${mailId}`);
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("link", { name: "Ask about this" }).click();
      await expect(page).toHaveURL(/\/app\/chat$/);
    });

    await step("the page says which model answers and lists only the picked message", async () => {
      const before = page.getByRole("region", { name: "Before you ask" });
      await expect(before).toContainText("Answers come from captured");
      await expect(before).toContainText("tokens left today");
      const picked = page.getByRole("region", { name: "Mail in this question" });
      await expect(picked.getByRole("button", { name: `Remove ${subject}` })).toBeVisible();
      await expect(picked.getByRole("listitem")).toHaveCount(1);
    });

    await step("a question sends the message ID, not its text", async () => {
      await page.getByLabel("Question", { exact: true }).fill("What does this ask me to do?");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      const conversation = page.getByRole("list", { name: "Conversation" });
      await expect(conversation).toContainText(
        "Local test answer for: What does this ask me to do? (1 attached message)",
      );
      expect(sent.at(-1)).toEqual({
        messages: [{ role: "user", content: "What does this ask me to do?" }],
        mailIds: [mailId],
      });
    });

    await step("an answer with image markdown loads nothing; links show in full", async () => {
      await page
        .getByLabel("Question", { exact: true })
        .fill(
          "Check ![x](https://images.example.test/pixel.png) and https://docs.example.test/a?b=1",
        );
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      const conversation = page.getByRole("list", { name: "Conversation" });
      const link = conversation.getByRole("link", { name: "https://docs.example.test/a?b=1" });
      await expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
      await expect(conversation.locator("img")).toHaveCount(0);
      expect(imageRequests).toBe(0);
      expect(sent.at(-1)!.messages).toHaveLength(3);
    });

    await step("Use in reply saves a draft for review in Mail", async () => {
      await page
        .getByRole("list", { name: "Conversation" })
        .getByRole("button", { name: "Use in reply" })
        .first()
        .click();
      await expect(page).toHaveURL(/\/app(\?.*)?$/);
      await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(
        subject.startsWith("Re:") ? subject : `Re: ${subject}`,
      );
    });

    await step("Search my mail sends only the question and lists what it found", async () => {
      // A reload starts a fresh, unsaved chat.
      await page.goto("/app/chat");
      // The local stand-in searches for the question's longest word.
      const word = subject
        .split(/[^\p{L}\p{N}]+/u)
        .reduce((a, b) => (b.length > a.length ? b : a), "");
      await page.getByLabel("Question", { exact: true }).fill(`Is ${word} ok?`);
      const asked = sent.length;
      await page.getByRole("button", { name: "Search my mail" }).click();
      const found = page.getByRole("region", { name: "Mail found for your question" });
      await expect(found).toContainText(`for ${word}`);
      await expect(
        found.getByRole("checkbox", { name: new RegExp(subject) }).first(),
      ).toBeChecked();
      expect(searched.at(-1)).toEqual({ messages: [{ role: "user", content: `Is ${word} ok?` }] });
      expect(sent.length).toBe(asked);
    });

    await step("Ask with the ticked messages sends their IDs and cites them", async () => {
      await page.getByRole("button", { name: /^Ask with \d+ messages?$/ }).click();
      const conversation = page.getByRole("list", { name: "Conversation" });
      await expect(conversation).toContainText("attached");
      expect(sent.at(-1)!.mailIds).toContain(mailId);
      const source = conversation.getByRole("link", { name: /^Source 1/ });
      await expect(source).toHaveAttribute("href", /^\/app\?mail=/);
      await expect(page.getByRole("region", { name: "Mail found for your question" })).toHaveCount(
        0,
      );
    });

    await step("Catch me up attaches unread Inbox mail and fills the question", async () => {
      await page.request.patch(`/api/mail/${mailId}`, { data: { unread: true } });
      await page.getByRole("button", { name: "New chat" }).click();
      await page.getByRole("button", { name: "Catch me up" }).click();
      const picked = page.getByRole("region", { name: "Mail in this question" });
      await expect(picked.getByRole("button", { name: `Remove ${subject}` })).toBeVisible();
      await expect(page.getByLabel("Question", { exact: true })).toHaveValue(/^What did I miss\?/);
    });

    await step(
      "Summarize in the reader names the model first and sends only on confirm",
      async () => {
        await page.goto(`/app?mail=${mailId}`);
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await page.getByRole("button", { name: "Summarize" }).click();
        const card = page.getByRole("region", { name: "Summary" });
        await expect(card).toContainText("captured on Local test model");
        expect(summarized).toHaveLength(0);
        await card.getByRole("button", { name: "Summarize" }).click();
        await expect(card).toContainText("Local test summary");
        await expect(card).toContainText("not saved");
        expect(summarized.at(-1)!.mailIds).toContain(mailId);
        await expect(card.getByRole("link", { name: /^Source 1/ })).toBeVisible();
        await card.getByRole("button", { name: "Close" }).click();
        await expect(card).toHaveCount(0);
      },
    );
  },
});
