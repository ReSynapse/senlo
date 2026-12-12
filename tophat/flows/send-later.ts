import { expect } from "../lib/expect.ts";
import type { Page } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

const NINA = "Read A little space to think";

export default defineFlow({
  name: "send-later",
  description:
    "Undo a send inside its window, let a held send go out, and schedule a send then cancel it or send it now. The reader has no Snooze (ADR 0250).",
  async run({ page, step, uniqueEmail, mailbox }) {
    // Held sends leave on a server timer; allow for a loaded local Worker.
    page.setDefaultTimeout(30_000);
    const recipient = uniqueEmail("later-recipient");
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      await page.locator("#mail-navigation").waitFor({ state: "attached" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    // On a phone the reader closes by itself once its message leaves the view.
    const back = async () => {
      const button = page.getByRole("button", { name: "Back to inbox" });
      if (await button.isVisible()) await button.click({ timeout: 2_000 }).catch(() => {});
    };
    const compose = async (subject: string) => {
      await nav("Compose");
      await page.getByLabel("To", { exact: true }).fill(recipient);
      await page.getByLabel("Subject", { exact: true }).fill(subject);
      await page.getByLabel("Message", { exact: true }).fill(`About ${subject.toLowerCase()}.`);
    };
    // A draft opens in the reader; its editor may already be showing.
    const editDraft = async () => {
      const subject = page.getByLabel("Subject", { exact: true });
      const edit = page.getByRole("button", { name: "Edit draft", exact: true });
      await expect(subject.or(edit).first()).toBeVisible();
      // The reader may open the editor itself while this click waits.
      if (!(await subject.isVisible())) await edit.click({ timeout: 3_000 }).catch(() => {});
      await expect(subject).toBeVisible();
    };
    const sendOptions = (p: Page) => p.getByRole("button", { name: "Schedule send", exact: true });

    await step("a mailbox opens with sample conversations", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Later Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("send-later"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      // Sample mail is written in one request; a busy machine can take a while.
      await expect(page.getByRole("button", { name: NINA })).toBeVisible({ timeout: 60_000 });
    });

    await step("the reader keeps or trashes mail; it offers no Snooze", async () => {
      await page.getByRole("button", { name: NINA }).click();
      await expect(page.getByRole("button", { name: "Move message to trash" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Snooze", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Archive message" })).toHaveCount(0);
      await back();
    });

    await step("the send menu offers times and the undo window", async () => {
      await compose("Second thoughts");
      await sendOptions(page).click();
      const menu = page.locator("#schedule-send-menu");
      await expect(menu.getByRole("button", { name: /^Tomorrow morning/ })).toBeVisible();
      await menu.getByLabel("Undo send").selectOption("10");
    });

    await step("Send waits for undo and Undo brings the draft back", async () => {
      // Escape closes only the menu; the message stays open.
      await page.keyboard.press("Escape");
      await expect(page.locator("#schedule-send-menu")).toBeHidden();
      await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      const toast = page.locator(".held-toast");
      await expect(toast).toContainText(/Sending in \d+s/);
      // The bar drains from full to empty over the window.
      await expect(toast.locator(".held-progress")).toBeVisible();
      await toast.getByRole("button", { name: "Undo", exact: true }).click();
      // Undo reopens the draft for editing, then it waits in Drafts.
      await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("Second thoughts");
      await back();
      await expect(page.getByRole("heading", { name: "Drafts", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Read Second thoughts" })).toBeVisible();
      // Nothing reached the outbox.
      const held = await page.request.get("/api/mail?folder=sent");
      expect(
        ((await held.json()) as { messages: { subject: string }[] }).messages.some(
          (m) => m.subject === "Second thoughts",
        ),
      ).toBe(false);
    });

    await step("a held send goes out when its window closes", async () => {
      await page.getByRole("button", { name: "Read Second thoughts" }).click();
      await editDraft();
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      const toast = page.locator(".held-toast");
      await expect(toast).toContainText(/Sending in \d+s/);
      // The server sends it; the toast reports where it went.
      await expect(toast).toContainText("Sent", { timeout: 60_000 });
      const output = await mailbox(recipient, "user-message", { requireLink: false });
      expect(output.subject).toBe("Second thoughts");
    });

    await step("schedule send holds a draft in Scheduled until its time", async () => {
      await compose("Monday plans");
      await sendOptions(page).click();
      const menu = page.locator("#schedule-send-menu");
      await expect(menu.getByRole("button", { name: /^Tomorrow morning/ })).toBeVisible();
      await menu.getByRole("button", { name: /^Tomorrow morning/ }).click();
      await expect(page.locator(".held-toast")).toContainText(/Sends tomorrow/);
      await nav("Scheduled");
      await page.getByRole("button", { name: "Read Monday plans" }).click();
      await expect(page.getByRole("region", { name: "Scheduled send" })).toContainText(
        /Sends tomorrow/,
      );
    });

    await step("cancel and edit returns a scheduled send to Drafts", async () => {
      await page.getByRole("button", { name: "Cancel and edit", exact: true }).click();
      // The draft opens for editing and the scheduled toast is gone.
      await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("Monday plans");
      await expect(page.locator(".held-toast")).toHaveCount(0);
      await back();
      await expect(page.getByRole("heading", { name: "Drafts", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Read Monday plans" })).toBeVisible();
    });

    await step("send now sends a scheduled message straight away", async () => {
      await page.getByRole("button", { name: "Read Monday plans" }).click();
      await editDraft();
      await sendOptions(page).click();
      await page
        .locator("#schedule-send-menu")
        .getByRole("button", { name: /^Tomorrow afternoon/ })
        .click();
      await nav("Scheduled");
      await page.getByRole("button", { name: "Read Monday plans" }).click();
      await page.getByRole("button", { name: "Send now", exact: true }).click();
      await back();
      await expect(page.getByRole("heading", { name: "Nothing scheduled" })).toBeVisible();
      const output = await mailbox(recipient, "user-message", { requireLink: false });
      expect(output.subject).toBe("Monday plans");
    });
  },
});
