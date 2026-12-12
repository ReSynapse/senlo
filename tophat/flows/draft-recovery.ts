import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";
import { formatStorageBytes, SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";

export default defineFlow({
  name: "draft-recovery",
  description:
    "Save on close, recover unsaved text, prevent replacement, save incomplete drafts, edit and deliver one draft, then clear recovery on sign-out.",
  expected: {
    responses: [{ status: 413, path: /^\/api\/mail\/drafts\/[^/]+$/ }],
    console: [/status of 413.*\/api\/mail\/drafts\//],
  },
  async run({ page, step, uniqueEmail, mailbox }) {
    const email = uniqueEmail("draft-recovery"),
      recipient = uniqueEmail("draft-recipient");
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    // Leaving the page while writing keeps the text only in this tab until it is saved.
    const reloadWhileWriting = async (text: string) => {
      await nav("Compose");
      await page.getByLabel("Message", { exact: true }).fill(text);
      page.once("dialog", async (dialog) => {
        await dialog.accept();
      });
      await page.reload();
      await expect(page.getByText(/isn’t saved yet\./)).toBeVisible();
    };
    await step("a mailbox opens with sample conversations", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Draft Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(
        page.getByRole("button", { name: "Read A little space to think" }),
      ).toBeVisible();
    });
    await step("closing the editor saves the message to Drafts", async () => {
      await nav("Compose");
      await page.getByLabel("Subject", { exact: true }).fill("Kept on close");
      await page.getByLabel("Message", { exact: true }).fill("Closing does not lose this.");
      await page.keyboard.press("Escape");
      await expect(page.getByText("Draft saved.", { exact: true })).toBeVisible();
      await expect(page.getByText(/isn’t saved yet\./)).toHaveCount(0);
      await nav("Drafts");
      await page.getByRole("button", { name: "Read Kept on close", exact: true }).click();
      // Later steps count one draft, so this one goes to Trash.
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await nav("Inbox");
    });
    await step("page reload restores unsaved text in the same browser tab", async () => {
      await reloadWhileWriting("An idea I do not want to lose.");
      await page.getByRole("button", { name: "Resume draft", exact: true }).click();
      await expect(page.getByRole("region", { name: "New message", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeInViewport();
      await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
        "An idea I do not want to lose.",
      );
      await expect(page.getByLabel("To", { exact: true })).toHaveValue("");
    });
    await step("starting a reply saves recovered text in Drafts before switching", async () => {
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Read A little space to think" }).click();
      await page.getByRole("button", { name: "Reply", exact: true }).click();
      await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await nav("Drafts");
      await page.getByRole("button", { name: "Read (No subject)", exact: true }).click();
      await openDraftEditor(page);
      await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
        "An idea I do not want to lose.",
      );
      await page.getByLabel("To", { exact: true }).fill("unfinished");
    });
    await step("an incomplete recipient and empty subject can be saved as a draft", async () => {
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "New message", exact: true }),
      ).not.toBeVisible();
      await nav("Drafts");
      await page.getByRole("button", { name: "Read (No subject)", exact: true }).click();
      // The draft opens straight into its editor; its subject is the empty Subject field.
      const editor = page.getByRole("region", { name: "Edit draft", exact: true });
      await expect(editor).toBeVisible();
      await expect(editor.getByLabel("Subject", { exact: true })).toHaveValue("");
    });
    await step(
      "a full-workspace refusal keeps unsaved text and the previous saved draft",
      async () => {
        await openDraftEditor(page);
        const before = await page.request.get("/api/mail?folder=drafts");
        const saved = (await before.json()).messages[0];
        const message = `This workspace would exceed its ${formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes)} storage limit. Delete messages or empty Trash to make room.`;
        // Only the quota refusal is simulated; local D1 tests prove enforcement.
        await page.route("**/api/mail/drafts/*", (route) =>
          route.fulfill({
            status: 413,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "payload_too_large", message } }),
          }),
        );
        try {
          await page
            .getByLabel("Message", { exact: true })
            .fill("My unsaved text waits for space.");
          await page.getByRole("button", { name: "Save draft", exact: true }).click();
          await expect(page.locator(".composition-pane").getByRole("alert")).toHaveText(message);
          await expect(page.getByText("Draft saved.", { exact: true })).toHaveCount(0);
          await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
            "My unsaved text waits for space.",
          );
          const read = await page.request.get(`/api/mail/${saved.id}`);
          expect((await read.json()).message.text).toBe(saved.text);
          const listed = await page.request.get("/api/mail?folder=drafts");
          expect((await listed.json()).messages).toHaveLength(1);
        } finally {
          await page.unroute("**/api/mail/drafts/*");
        }
      },
    );
    await step("editing a saved draft updates it without duplicating it", async () => {
      await openDraftEditor(page);
      await expect(page.getByLabel("To", { exact: true })).toHaveValue("unfinished");
      await page.getByLabel("To", { exact: true }).fill(recipient);
      await page.getByLabel("Subject", { exact: true }).fill("Finished thought");
      await page.getByLabel("Message", { exact: true }).fill("A finished message.");
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      if (await page.getByRole("button", { name: "Back to inbox" }).isVisible())
        await page.getByRole("button", { name: "Back to inbox" }).click();
      await expect(page.getByText("1 result", { exact: true })).toBeAttached();
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
    });
    await step("trashed drafts restore to Drafts and remain editable", async () => {
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await nav("Trash");
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
      await page.getByRole("button", { name: "Restore draft", exact: true }).click();
      await nav("Drafts");
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
      await openDraftEditor(page);
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).toBeVisible();
      await expect(page.getByLabel("Message", { exact: true })).toHaveValue("A finished message.");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).not.toBeVisible();
    });
    await step("the completed draft is delivered once and appears in sent mail", async () => {
      await openDraftEditor(page);
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      const output = await mailbox(recipient, "user-message", { requireLink: false });
      expect(output.subject).toBe("Finished thought");
      expect(output.text).toBe("A finished message.");
      await nav("Sent");
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Finished thought", exact: true }),
      ).toBeVisible();
    });
    await step("trashed sent messages restore to Sent and are not drafts", async () => {
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await nav("Trash");
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
      await page.getByRole("button", { name: "Move to Sent", exact: true }).click();
      await nav("Sent");
      await page.getByRole("button", { name: "Read Finished thought", exact: true }).click();
      await expect(page.getByRole("button", { name: "Edit draft", exact: true })).not.toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Finished thought", exact: true }),
      ).toBeVisible();
    });
    await step("discarding unsaved changes requires an explicit choice", async () => {
      await reloadWhileWriting("Disposable text");
      await page.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Keep your current draft?" })).toBeVisible();
      await page.getByRole("button", { name: "Discard unsaved changes", exact: true }).click();
      await expect(page.getByText(/isn’t saved yet\./)).not.toBeVisible();
    });
    await step("signing out offers save or discard", async () => {
      await reloadWhileWriting("Private unfinished text");
      await nav("Sign out");
      await expect(
        page.getByRole("dialog", { name: "Save your draft before signing out?" }),
      ).toBeVisible();
    });
    await step("saving before sign-out clears recovery without losing the draft", async () => {
      await page.getByRole("button", { name: "Save draft and sign out", exact: true }).click();
      // Without a public site "/" reopens the app, which asks to sign in (ADR 0254).
      await expect(page).toHaveURL(/\/sign-in/);
      const recoveredKeys = await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith("senlo:composition:")),
      );
      expect(recoveredKeys).toEqual([]);
    });
    await step("the saved unfinished message is available after signing back in", async () => {
      await page.goto("/sign-in");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      let release!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      const initialInbox = (url: URL) =>
        url.pathname === "/api/mail" && url.searchParams.get("folder") === "inbox";
      await page.route(initialInbox, async (route) => {
        await held;
        await route.continue();
      });
      const started = page.waitForRequest((request) => initialInbox(new URL(request.url())));
      try {
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page).toHaveURL(/\/app$/);
        await started;
        // Changing folder before the initial read settles must start a Drafts read.
        await nav("Drafts");
      } finally {
        release();
      }
      await page.getByRole("button", { name: "Read (No subject)", exact: true }).click();
      await page.unroute(initialInbox);
      // The draft opens straight into its editor.
      await expect(
        page
          .getByRole("region", { name: "Edit draft", exact: true })
          .getByLabel("Message", { exact: true }),
      ).toHaveValue("Private unfinished text");
    });
    await step("discard and sign-out clear recovery content", async () => {
      await reloadWhileWriting("Disposable unsaved composition");
      await nav("Sign out");
      await page.getByRole("button", { name: "Discard and sign out", exact: true }).click();
      // Without a public site "/" reopens the app, which asks to sign in (ADR 0254).
      await expect(page).toHaveURL(/\/sign-in/);
      const recoveredKeys = await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith("senlo:composition:")),
      );
      expect(recoveredKeys).toEqual([]);
    });
  },
});
