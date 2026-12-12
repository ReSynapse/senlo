import { fileURLToPath } from "node:url";
import { expect } from "../lib/expect.ts";
import { listDevMailbox } from "../../src/core/contracts/dev.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";

const NINA = "Read A little space to think";
const SIGNATURE = "Sig Walker\nsenlo walkthrough";
const LOGO = "https://images.example.test/logo.png";
const BLOCK = `\n\n-- \n${SIGNATURE}`;
const SENDER = "sender@incoming.example.test";
const HELLO = "Hello from above the line. See [the plan](https://example.test/plan).";

export default defineFlow({
  name: "signature-auto-reply",
  description:
    "Save a signature with a logo, verify both outgoing formats, and see a verified arrival answered only once by the automatic reply.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    page.setDefaultTimeout(30_000);
    await page.route(LOGO, (route) =>
      route.fulfill({
        contentType: "image/png",
        path: fileURLToPath(new URL("../../public/icon-192.png", import.meta.url)),
      }),
    );
    const logo = () =>
      page
        .frameLocator('iframe[title="Signature logo preview"]')
        .getByRole("img", { name: "Signature logo", exact: true });
    const signature = () => page.getByRole("group", { name: "Signature", exact: true });
    const body = () => page.getByLabel("Message", { exact: true });
    // Local development names its capture: "Send to local outbox".
    const send = () => page.getByRole("button", { name: /^Send( to local outbox)?$/ });
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      await page.locator("#mail-navigation").waitFor({ state: "attached" });
      if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true")
        await toggle.click();
      await page.locator("#mail-navigation").getByRole("button", { name, exact: true }).click();
    };
    const recipient = uniqueEmail("signature-recipient");
    let mailboxId = "",
      address = "";

    await step("a mailbox opens with sample conversations", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Sig Walker");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("signature"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await expect(page.getByRole("button", { name: NINA, exact: true })).toBeVisible({
        timeout: 60_000,
      });
      const box = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0];
      mailboxId = box.id;
      address = box.address;
    });

    await step("Settings offers signature and auto-reply for the address", async () => {
      await openSetting(page, "Mail settings");
      await expect(page).toHaveURL(/\/app\/mail-settings$/);
      await expect(page.getByRole("heading", { name: "Mail settings", exact: true })).toBeVisible();
      await expect(page.getByText(`For ${address}`)).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Save signature", exact: true }),
      ).toBeDisabled();
      await expect(
        page.getByRole("button", { name: "Save automatic reply", exact: true }),
      ).toBeDisabled();
    });

    await step("saving the signature shows a toast and keeps the form in place", async () => {
      await page.getByLabel("Signature text", { exact: true }).fill(SIGNATURE);
      await page.getByLabel("Logo image URL", { exact: true }).fill(LOGO);
      const save = page.getByRole("button", { name: "Save signature", exact: true });
      await save.scrollIntoViewIfNeeded();
      const before = await save.boundingBox();
      await save.click();
      const toast = page.locator(".mail-toast").getByRole("status");
      await expect(toast).toHaveText("Signature saved.");
      const after = await save.boundingBox();
      expect(after?.y).toBe(before?.y);
      await page.getByRole("button", { name: "Dismiss notification", exact: true }).click();
      await expect(toast).toHaveCount(0);
    });

    await step("a new message starts with the signature and nothing to send yet", async () => {
      await nav("Compose");
      await expect(body()).toHaveValue("");
      await expect(signature()).toBeVisible();
      await expect(logo()).toBeVisible();
      const signatureText = signature().locator(".composer-signature-text");
      expect(await signatureText.textContent()).toBe(SIGNATURE);
      const image = await page.locator('iframe[title="Signature logo preview"]').boundingBox();
      const text = await signatureText.boundingBox();
      expect(image!.x + image!.width).toBeLessThan(text!.x);
      expect(
        await logo().evaluate((image: HTMLImageElement) => image.naturalWidth),
      ).toBeGreaterThan(0);
      await page.getByLabel("To", { exact: true }).fill(recipient);
      await page.getByLabel("Subject", { exact: true }).fill("Signed");
      await expect(send()).toBeDisabled();
      await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeEnabled();
    });

    await step("typing goes above the signature and the draft keeps one copy", async () => {
      await body().focus();
      await page.keyboard.type(HELLO);
      await expect(body()).toHaveValue(HELLO);
      await expect(send()).toBeEnabled();
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await nav("Drafts");
      await page
        .getByRole("button", { name: /Signed/ })
        .first()
        .click();
      const subject = page.getByLabel("Subject", { exact: true });
      const edit = page.getByRole("button", { name: "Edit draft", exact: true });
      await expect(subject.or(edit).first()).toBeVisible();
      if (!(await subject.isVisible())) await edit.click({ timeout: 3_000 }).catch(() => {});
      await expect(body()).toHaveValue(HELLO);
      await expect(logo()).toBeVisible();
      expect(
        await logo().evaluate((image: HTMLImageElement) => image.naturalWidth),
      ).toBeGreaterThan(0);
      expect(await signature().locator(".composer-signature-text").textContent()).toBe(SIGNATURE);
      await page.getByRole("button", { name: "Edit signature", exact: true }).click();
      await expect(body()).toHaveValue(`${HELLO}${BLOCK}`);
      await expect(signature()).toHaveCount(0);
      await page.getByRole("button", { name: "Preview signature", exact: true }).click();
      await expect(body()).toHaveValue(HELLO);
      await expect(signature()).toBeVisible();
      note(
        "Reopening the saved draft shows one horizontal signature and preserves its editable text.",
      );
    });

    await step(
      "Send stays in place with a spinner until local delivery accepts the message",
      async () => {
        await send().scrollIntoViewIfNeeded();
        const before = await send().boundingBox();
        const release = Promise.withResolvers<void>();
        const intercept = "**/api/mail/*/send";
        await page.route(intercept, async (route) => {
          await release.promise;
          await route.continue();
        });
        try {
          const request = page.waitForRequest((req) => /\/api\/mail\/[^/]+\/send$/.test(req.url()));
          await send().click();
          await request;
          await expect(send()).toHaveAttribute("aria-busy", "true");
          await expect(send()).toBeDisabled();
          await expect(body()).toBeVisible();
          await expect(page.getByText("Draft saved.", { exact: true })).toHaveCount(0);
          await expect(
            page.getByText(
              "Your draft is kept here. Saving will be available when the mailbox is ready.",
            ),
          ).toHaveCount(0);
          expect(await send().boundingBox()).toEqual(before);
        } finally {
          release.resolve();
        }
        await expect(page.getByRole("region", { name: "Edit draft", exact: true })).toHaveCount(0);
        await page.unroute(intercept);
        const sent = await mailbox(recipient, "user-message", { requireLink: false });
        expect(sent.text).toBe(`${HELLO}${BLOCK}`);
        const capture = await page.request.get(
          `${listDevMailbox.path}?to=${encodeURIComponent(recipient)}`,
        );
        const { messages } = listDevMailbox.response.parse(await capture.json());
        const html = messages.find((message) => message.template === "user-message")?.html;
        expect(html).toBeTruthy();
        const signatureRow = await page.evaluate((message) => {
          const document = new DOMParser().parseFromString(message ?? "", "text/html");
          const row = document.querySelector<HTMLTableRowElement>('table[role="presentation"] tr');
          return Array.from(row?.cells ?? []).map((cell) => ({
            image: cell.querySelector("img")?.getAttribute("src") ?? null,
            background: cell.querySelector("td[bgcolor]")?.getAttribute("bgcolor") ?? null,
            text: cell.textContent,
          }));
        }, html);
        // The Markdown link arrives as a real link in the HTML part.
        const link = await page.evaluate((message) => {
          const document = new DOMParser().parseFromString(message ?? "", "text/html");
          const anchor = document.querySelector("a");
          return { href: anchor?.getAttribute("href"), text: anchor?.textContent };
        }, html);
        expect(link).toEqual({ href: "https://example.test/plan", text: "the plan" });
        expect(signatureRow).toEqual([
          { image: LOGO, background: "#101828", text: "" },
          { image: null, background: null, text: SIGNATURE.replaceAll("\n", "") },
        ]);
      },
    );

    await step(
      "sending a new message keeps the same editor during the first draft save",
      async () => {
        await nav("Compose");
        const firstRecipient = uniqueEmail("composer-first-send");
        await page.getByLabel("To", { exact: true }).fill(firstRecipient);
        await page.getByLabel("Subject", { exact: true }).fill("First send");
        await body().focus();
        await page.keyboard.type("This message has not been saved before.");
        await send().scrollIntoViewIfNeeded();
        const before = await send().boundingBox();
        const release = Promise.withResolvers<void>();
        const intercept = "**/api/mail/draft-creations/*";
        await page.route(intercept, async (route) => {
          await release.promise;
          await route.continue();
        });
        try {
          const request = page.waitForRequest(
            (req) => req.method() === "PUT" && req.url().includes("/api/mail/draft-creations/"),
          );
          await send().click();
          await request;
          await expect(send()).toHaveAttribute("aria-busy", "true");
          await expect(
            page.getByRole("region", { name: "New message", exact: true }),
          ).toBeVisible();
          await expect(page.getByRole("region", { name: "Draft save recovery" })).toHaveCount(0);
          expect(await send().boundingBox()).toEqual(before);
        } finally {
          release.resolve();
        }
        await expect(page.getByRole("region", { name: "New message", exact: true })).toHaveCount(0);
        await page.unroute(intercept);
        await mailbox(firstRecipient, "user-message", { requireLink: false });
      },
    );

    await step("a reply rests as one line and gets the signature on first focus", async () => {
      await nav("Inbox");
      await page.getByRole("button", { name: NINA, exact: true }).click();
      await expect(body()).toHaveValue("");
      await body().focus();
      await expect(signature()).toBeVisible();
      await expect(body()).toHaveValue("");
      await page.keyboard.type("Thanks!");
      await page.getByRole("button", { name: "Remove logo", exact: true }).click();
      await body().focus();
      await expect(page.getByTitle("Signature logo preview")).toHaveCount(0);
      await expect(body()).toHaveValue(`Thanks!${BLOCK}`);
    });

    await step("a second address has its own settings", async () => {
      // Keep the reply as a draft so nothing unsaved is left behind.
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      // A reserved development domain with a mailbox that receives its own mail.
      const fixture = await page.request.post("/api/dev/mail-routing", { data: {} });
      expect(fixture.status()).toBe(200);
      const created = await page.request.post("/api/mailboxes", {
        data: { domainId: (await fixture.json()).domainId, localPart: "away", name: "Away desk" },
      });
      expect(created.status()).toBe(201);
      const box = (await created.json()).mailbox;
      mailboxId = box.id;
      address = box.address;
      await openSetting(page, "Mail settings");
      const choice = page.getByLabel("Address", { exact: true });
      await expect(page.getByLabel("Signature text", { exact: true })).toHaveValue(SIGNATURE);
      await choice.selectOption({ label: address });
      await expect(page.getByLabel("Signature text", { exact: true })).toHaveValue("");
      await expect(page.getByLabel("Logo image URL", { exact: true })).toHaveValue("");
    });

    await step("the automatic reply turns on for that address", async () => {
      await page.getByLabel("Reply automatically to mail sent to this address").check();
      await page.getByLabel("Subject", { exact: true }).fill("Away this week");
      await page.getByLabel("Reply", { exact: true }).fill("I am away and will answer on Monday.");
      const save = page.getByRole("button", { name: "Save automatic reply", exact: true });
      await save.scrollIntoViewIfNeeded();
      const before = await save.boundingBox();
      await save.click();
      await expect(page.locator(".mail-toast").getByRole("status")).toHaveText(
        "Automatic reply is on.",
      );
      await expect(page.getByTestId("auto-reply-state")).toHaveText("On now");
      expect((await save.boundingBox())?.y).toBe(before?.y);
    });

    await step("a verified arrival is answered once, as sent mail with reply headers", async () => {
      const arrive = async () => {
        const response = await page.request.post(createForwardingPreview.path, {
          data: { mailboxId, mode: "held", spam: "verified", direct: true },
        });
        expect(response.status()).toBe(200);
      };
      await arrive();
      const reply = await mailbox(SENDER, "user-message", { requireLink: false });
      expect(reply.subject).toBe("Away this week");
      expect(reply.text).toBe("I am away and will answer on Monday.");
      // A second message from the same sender inside the window gets no second reply.
      await arrive();
      const captured = (
        await (await page.request.get(`/api/dev/mailbox?to=${encodeURIComponent(SENDER)}`)).json()
      ).messages as { from: string; headers?: Record<string, string>; template: string }[];
      const replies = captured.filter(
        (message) => message.from === address && message.template === "user-message",
      );
      expect(replies).toHaveLength(1);
      expect(replies[0]!.headers?.["Auto-Submitted"]).toBe("auto-replied");
      expect(replies[0]!.headers?.["X-Auto-Response-Suppress"]).toBe("All");
      await nav("Sent");
      await expect(page.getByRole("button", { name: /Away this week/ })).toHaveCount(1);
      note("The sender is a fixed development fixture; no mail left the machine.");
    });

    await step("turning it off stops further replies", async () => {
      await openSetting(page, "Mail settings");
      await page.getByLabel("Address", { exact: true }).selectOption({ label: address });
      await page.getByLabel("Reply automatically to mail sent to this address").uncheck();
      await page.getByRole("button", { name: "Save automatic reply", exact: true }).click();
      await expect(page.locator(".mail-toast").getByRole("status")).toHaveText(
        "Automatic reply is off.",
      );
      await expect(page.getByTestId("auto-reply-state")).toHaveCount(0);
    });
  },
});
