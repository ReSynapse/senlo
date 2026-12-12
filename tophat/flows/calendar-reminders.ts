import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { showWeekOf } from "../lib/show-week.ts";

export default defineFlow({
  name: "calendar-reminders",
  description:
    "A person sets their reminder choices, saves an event with a reminder, sees it in the app when it is due and gets it by email; a second reminder can be added and removed in the editor.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("reminders");
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    await step("reminder choices show the defaults and save a change", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Reminder Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      // Reminder mail goes only to a confirmed account address.
      const verification = await mailbox(email, "verify-email");
      await page.goto(verification.link);
      await page.goto("/app");
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      await nav("Calendar");
      await page.getByRole("button", { name: "Reminders", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Reminders", exact: true });
      await expect(
        dialog.getByRole("checkbox", { name: "Show reminders in the app" }),
      ).toBeChecked();
      await expect(dialog.getByRole("checkbox", { name: "Email me reminders" })).toBeChecked();
      await expect(dialog.getByLabel("Reminder 1", { exact: true })).toHaveValue("10");
      await dialog.getByRole("button", { name: "Add reminder", exact: true }).click();
      await expect(dialog.getByLabel("Reminder 1", { exact: true })).toHaveValue("0");
      await dialog.getByLabel("Reminder 2", { exact: true }).selectOption("60");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "Reminders", exact: true }).click();
      await expect(dialog.getByLabel("Reminder 1", { exact: true })).toHaveValue("0");
      await expect(dialog.getByLabel("Reminder 2", { exact: true })).toHaveValue("60");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    });
    await step("a new event offers those reminders; one can be removed and changed", async () => {
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await expect(form.getByLabel("Reminder 1", { exact: true })).toHaveValue("0");
      await expect(form.getByLabel("Reminder 2", { exact: true })).toHaveValue("60");
      await form.getByRole("button", { name: "Remove reminder 1", exact: true }).click();
      await form.getByLabel("Reminder 1", { exact: true }).selectOption("10");
      await expect(form.getByLabel("Reminder 2", { exact: true })).toHaveCount(0);
      // Ten minutes from now, rounded up to the minute: its reminder is due within a minute.
      // A string keeps the bundler's helpers out of the page.
      const start = (await page.evaluate(`(() => {
        const at = new Date(Math.ceil((Date.now() + 10 * 60000) / 60000) * 60000);
        const pad = (value) => String(value).padStart(2, "0");
        const local = (date) =>
          date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
          "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
        return { start: local(at), end: local(new Date(at.getTime() + 30 * 60000)) };
      })()`)) as { start: string; end: string };
      await form.getByLabel("Event title", { exact: true }).fill("Standup with Ada");
      await form.getByLabel("Starts", { exact: true }).fill(start.start);
      await form.getByLabel("Ends", { exact: true }).fill(start.end);
      await form.getByLabel("Location", { exact: true }).fill("Room 4");
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      // Ten minutes from late Sunday evening is next week.
      await showWeekOf(page, start.start);
      await page.getByRole("button", { name: "Edit event Standup with Ada", exact: true }).click();
      const edit = page.getByRole("dialog", { name: "Edit event", exact: true });
      await expect(edit.getByLabel("Reminder 1", { exact: true })).toHaveValue("10");
      await edit.getByRole("button", { name: "Cancel", exact: true }).click();
    });
    await step("the reminder shows in the app when it is due and can be dismissed", async () => {
      const notice = page.getByRole("status").filter({ hasText: "Standup with Ada" });
      await expect(notice).toBeVisible({ timeout: 90_000 });
      await expect(notice).toContainText("Today");
      await expect(notice).toContainText("Room 4");
    });
    await step("the same reminder arrives by email, once", async () => {
      const run = async () =>
        (await (await page.request.post("/api/dev/calendar-reminders", { data: {} })).json()) as {
          claimed: number;
          sent: number;
        };
      const first = await run();
      note(`Sweep: claimed ${first.claimed}, sent ${first.sent}.`);
      expect(first.sent).toBe(1);
      const message = await mailbox(email, "event-reminder");
      expect(message.subject).toBe("Reminder: Standup with Ada");
      expect(message.text).toContain("Room 4");
      expect(message.text).toContain("10 minutes before");
      expect((await run()).claimed).toBe(0);
      await page
        .getByRole("button", { name: "Dismiss reminder for Standup with Ada", exact: true })
        .click();
      await expect(page.getByRole("status").filter({ hasText: "Standup with Ada" })).toHaveCount(0);
    });
  },
});
