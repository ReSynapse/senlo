import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { mailShell } from "../lib/settings-menu.ts";

/**
 * Records every frame in which an editor sits below a read-only message while a
 * draft is involved: the flash the owner saw when opening a draft (AF-115).
 */
const RECORD = `(() => {
  window.__draftFlashes = [];
  window.__draftFrames = 0;
  const tick = () => {
    window.__draftFrames++;
    const reader = document.querySelector(".message-reader");
    const pane = document.querySelector(".composition-pane");
    if (
      reader &&
      pane &&
      getComputedStyle(pane).display !== "none" &&
      !pane.classList.contains("reply-resting") &&
      !reader.classList.contains("editing-draft") &&
      !reader.classList.contains("writing-new")
    )
      window.__draftFlashes.push(pane.getAttribute("aria-label") || pane.className);
    window.__draftRecording = requestAnimationFrame(tick);
  };
  tick();
})()`;

export default defineFlow({
  name: "draft-opening",
  description:
    "Opening a draft goes straight to its full editor, switching drafts or leaving one for a conversation never shows the editor below a read-only message first.",
  async run({ page, step, uniqueEmail, note }) {
    const nav = async (name: string) => {
      await expect(mailShell(page)).toBeVisible({ timeout: 30_000 });
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    // On a phone the reader covers the list; Back shows it again.
    const toList = async () => {
      const back = page.getByRole("button", { name: "Back to inbox" });
      if (await back.isVisible()) await back.click();
    };
    const editor = page.getByRole("region", { name: "Edit draft", exact: true });
    const record = () => page.evaluate(RECORD);
    const flashes = async () => {
      // Two frames after the last change, so a late swap would be caught.
      await page.waitForTimeout(800);
      const seen = await page.evaluate<{ flashes: string[]; frames: number }>(
        "(() => { cancelAnimationFrame(window.__draftRecording); return { flashes: window.__draftFlashes, frames: window.__draftFrames }; })()",
      );
      expect(seen.frames).toBeGreaterThan(2);
      return seen.flashes;
    };
    await step("two saved drafts wait in Drafts", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Draft Opener");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("draft-opening"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      // A cold dev server can take a while to show the first inbox.
      await expect(page.getByRole("button", { name: "Explore sample mail" })).toBeVisible({
        timeout: 30_000,
      });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(page.getByRole("button", { name: /^Read / }).first()).toBeVisible({
        timeout: 30_000,
      });
      for (const subject of ["First plan", "Second plan"]) {
        await nav("Compose");
        await expect(page.getByLabel("To", { exact: true })).toBeVisible();
        await page.getByLabel("To", { exact: true }).fill(uniqueEmail("draft-target"));
        await page.getByLabel("Subject", { exact: true }).fill(subject);
        await page.getByLabel("Message", { exact: true }).fill(`The ${subject.toLowerCase()}.`);
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        await expect(page.getByRole("region", { name: "New message" })).not.toBeVisible();
      }
      await nav("Drafts");
      await expect(
        page.getByRole("button", { name: "Read Second plan", exact: true }),
      ).toBeVisible();
    });
    await step("a draft opens straight into its editor", async () => {
      await record();
      await page.getByRole("button", { name: "Read First plan", exact: true }).click();
      await expect(editor).toBeVisible();
      await expect(editor.getByLabel("Message", { exact: true })).toHaveValue("The first plan.");
      expect(await flashes()).toEqual([]);
    });
    await step("the next draft replaces the editor without a bottom editor", async () => {
      await toList();
      await record();
      await page.getByRole("button", { name: "Read Second plan", exact: true }).click();
      await expect(editor.getByLabel("Message", { exact: true })).toHaveValue("The second plan.");
      expect(await flashes()).toEqual([]);
    });
    await step("leaving a draft for a conversation retires its editor", async () => {
      await toList();
      await nav("Inbox");
      await record();
      await page
        .getByRole("button", { name: /^Read / })
        .first()
        .click();
      await expect(editor).toHaveCount(0);
      await expect(page.locator(".message-reader .message-article").first()).toBeVisible();
      expect(await flashes()).toEqual([]);
    });
    await step("a draft opened from a conversation shows no reply editor first", async () => {
      await toList();
      await nav("Drafts");
      await record();
      await page.getByRole("button", { name: "Read First plan", exact: true }).click();
      await expect(editor.getByLabel("Message", { exact: true })).toHaveValue("The first plan.");
      const seen = await flashes();
      expect(seen).toEqual([]);
      note("No frame showed an editor below a read-only message.");
    });
  },
});
