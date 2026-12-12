import { listDevMailbox } from "../../src/core/contracts/dev.ts";
import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { mailShell } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "message-editor",
  description:
    "Write a message with bold, italic, a list, a quote and a link from the formatting row and Markdown shortcuts; the draft keeps them, and the sent mail has a matching HTML part beside its text.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const recipient = uniqueEmail("editor-recipient");
    const body = () => page.getByRole("textbox", { name: "Message", exact: true });
    const tool = (name: string) =>
      page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name, exact: true });
    const nav = async (name: string) => {
      await expect(mailShell(page)).toBeVisible({ timeout: 15000 });
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true")
        await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const expected = [
      "Hi **Nina**,",
      "",
      "Plans for _Friday_:",
      "- lunch",
      "- [the agenda](https://example.test/agenda)",
      "> Bring the notes",
    ].join("\n");

    await step("a new message shows the formatting row once you start writing", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Editor Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("editor"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await nav("Compose");
      await page.getByRole("combobox", { name: "To", exact: true }).fill(recipient);
      await page.getByLabel("Subject", { exact: true }).fill("Friday");
      await body().click();
      for (const name of ["Bold", "Italic", "Bulleted list", "Numbered list", "Quote", "Link"])
        await expect(tool(name)).toBeVisible();
    });

    await step("the toolbar and Markdown shortcuts format while typing", async () => {
      await page.keyboard.type("Hi ");
      await tool("Bold").click();
      await expect(tool("Bold")).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.type("Nina");
      await tool("Bold").click();
      await page.keyboard.type(",");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Plans for _Friday_:");
      await page.keyboard.press("Enter");
      await page.keyboard.type("- lunch");
      await page.keyboard.press("Enter");
      await page.keyboard.type("the agenda");
      for (let at = 0; at < "the agenda".length; at++) await page.keyboard.press("Shift+ArrowLeft");
      await tool("Link").click();
      await page.getByLabel("Link address", { exact: true }).fill("example.test/agenda");
      await page.getByRole("button", { name: "Add link", exact: true }).click();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.keyboard.type("> Bring the notes");
      await expect(body().locator("strong")).toHaveText("Nina");
      await expect(body().locator("em")).toHaveText("Friday");
      await expect(body().locator("ul > li")).toHaveCount(2);
      await expect(body().locator("a")).toHaveAttribute("href", "https://example.test/agenda");
      await expect(body().locator("blockquote")).toHaveText("Bring the notes");
      await expect(body()).toHaveValue(expected);
    });

    await step("a link address must be a web or email address", async () => {
      await page.keyboard.press("Home");
      await tool("Link").click();
      await page.getByLabel("Link address", { exact: true }).fill("javascript:alert(1)");
      await page.getByRole("button", { name: "Add link", exact: true }).click();
      await expect(page.locator(".message-editor-link").getByRole("alert")).toHaveText(
        "Use a web address (https://…) or an email address.",
      );
      await page.getByLabel("Link address", { exact: true }).press("Escape");
      await expect(page.getByLabel("Link address", { exact: true })).toHaveCount(0);
      await expect(body()).toHaveValue(expected);
    });

    await step("the saved draft reopens with its formatting", async () => {
      await page.getByRole("button", { name: "Save draft", exact: true }).click();
      await nav("Drafts");
      await page
        .getByRole("button", { name: /Friday/ })
        .first()
        .click();
      const edit = page.getByRole("button", { name: "Edit draft", exact: true });
      if (await edit.isVisible()) await edit.click();
      await expect(body()).toHaveValue(expected);
      await expect(body().locator("strong")).toHaveText("Nina");
    });

    await step("the sent mail carries the text as typed and matching HTML", async () => {
      await page.getByRole("button", { name: /^Send( to local outbox)?$/ }).click();
      const sent = await mailbox(recipient, "user-message", { requireLink: false });
      expect(sent.text).toBe(expected);
      const capture = await page.request.get(
        `${listDevMailbox.path}?to=${encodeURIComponent(recipient)}`,
      );
      const { messages } = listDevMailbox.response.parse(await capture.json());
      const html = messages.find((message) => message.template === "user-message")?.html ?? "";
      const shape = await page.evaluate((message) => {
        const document = new DOMParser().parseFromString(message, "text/html");
        return {
          strong: document.querySelector("strong")?.textContent,
          em: document.querySelector("em")?.textContent,
          items: Array.from(document.querySelectorAll("ul > li"), (item) => item.textContent),
          link: document.querySelector("a")?.getAttribute("href"),
          quote: document.querySelector("blockquote")?.textContent,
        };
      }, html);
      expect(shape).toEqual({
        strong: "Nina",
        em: "Friday",
        items: ["lunch", "the agenda"],
        link: "https://example.test/agenda",
        quote: "Bring the notes",
      });
      note("The text part is the composed Markdown; the HTML part shows the same formatting.");
    });
  },
});
