import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

const pad = (value: number) => String(value).padStart(2, "0");
const basicDate = (date: Date) =>
  `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;

/** A small file dated today, so its events fall in the week the calendar opens on. */
function calendarFile() {
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86_400_000);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//tophat//EN",
    "BEGIN:VEVENT",
    "UID:tophat-day@example.test",
    `DTSTART;VALUE=DATE:${basicDate(today)}`,
    `DTEND;VALUE=DATE:${basicDate(tomorrow)}`,
    "SUMMARY:Imported day off",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:tophat-series@example.test",
    `DTSTART:${basicDate(today)}T120000Z`,
    `DTEND:${basicDate(today)}T123000Z`,
    "RRULE:FREQ=DAILY;COUNT=2",
    "SUMMARY:Imported check-in",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:tophat-cancelled@example.test",
    `DTSTART:${basicDate(today)}T150000Z`,
    `DTEND:${basicDate(today)}T153000Z`,
    "STATUS:CANCELLED",
    "SUMMARY:Imported but cancelled",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

export default defineFlow({
  name: "calendar-import-export",
  description:
    "A person reviews and imports a calendar file, sees its events, finds a second import adds nothing, and exports the calendar as a file.",
  // The file that is not a calendar is refused with 422.
  expected: {
    console: [/status of 422/],
    responses: [{ status: 422, path: /^\/api\/calendars\/default\/import$/ }],
  },
  async run({ page, step, uniqueEmail }) {
    const email = uniqueEmail("calendar-file");
    const file = {
      name: "holidays.ics",
      mimeType: "text/calendar",
      buffer: Buffer.from(calendarFile()),
    };
    const list = page.getByRole("dialog", { name: "Calendars", exact: true });
    const form = page.getByRole("dialog", { name: "Import a calendar file", exact: true });
    const agenda = page.locator(".agenda-row");
    const openImport = async () => {
      await page.getByRole("button", { name: "Calendars", exact: true }).click();
      await list.getByRole("button", { name: "Import a file", exact: true }).click();
      await expect(form).toBeVisible();
    };
    await step("the review says what the file holds before anything is stored", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("File Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Calendar", exact: true }).first().click();
      await openImport();
      await form.getByLabel("Calendar file (.ics)", { exact: true }).setInputFiles(file);
      await form.getByRole("button", { name: "Review file", exact: true }).click();
      const review = form.locator(".calendar-import-review");
      await expect(review).toContainText("2 events");
      await expect(review).toContainText("2 events will be added");
      await expect(review).toContainText("1 cancelled in the file");
      await expect(agenda).toHaveCount(0);
    });
    await step("importing adds the events to the calendar", async () => {
      await form.getByRole("button", { name: "Import 2 events", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("2 events added to Calendar.");
      await form.getByRole("button", { name: "Done", exact: true }).click();
      await expect(agenda.filter({ hasText: "Imported day off" })).toHaveCount(1);
      await expect(agenda.filter({ hasText: "Imported check-in" }).first()).toBeVisible();
      await expect(agenda.filter({ hasText: "Imported but cancelled" })).toHaveCount(0);
    });
    await step("importing the same file again adds nothing", async () => {
      await openImport();
      await form.getByLabel("Calendar file (.ics)", { exact: true }).setInputFiles(file);
      await form.getByRole("button", { name: "Review file", exact: true }).click();
      await expect(form.locator(".calendar-import-review")).toContainText(
        "0 events will be added; 2 events already in your calendar",
      );
      await expect(
        form.getByRole("button", { name: "Import 0 events", exact: true }),
      ).toBeDisabled();
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
    });
    await step("a file that is not a calendar is refused with a plain message", async () => {
      await openImport();
      await form.getByLabel("Calendar file (.ics)", { exact: true }).setInputFiles({
        name: "notes.ics",
        mimeType: "text/calendar",
        buffer: Buffer.from("these are just notes"),
      });
      await form.getByRole("button", { name: "Review file", exact: true }).click();
      await expect(form.getByRole("alert")).toHaveText(
        "This file is not a calendar ReSynapse Mail can read.",
      );
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
    });
    await step("the calendar exports as a file other calendars can read", async () => {
      await page.getByRole("button", { name: "Calendars", exact: true }).click();
      const [saved] = await Promise.all([
        page.waitForEvent("download"),
        list.getByRole("button", { name: "Export Calendar", exact: true }).click(),
      ]).catch(async (error: unknown) => {
        throw new Error(`No download: ${await list.innerText().catch(() => "dialog closed")}`, {
          cause: error,
        });
      });
      expect(saved.suggestedFilename()).toBe("Calendar.ics");
      const stream = await saved.createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      expect(text).toContain("BEGIN:VCALENDAR");
      expect(text).toContain("UID:tophat-series@example.test");
      expect(text).toContain("RRULE:FREQ=DAILY;COUNT=2");
      expect(text).toContain("SUMMARY:Imported day off");
      await expect(list.getByRole("status")).toHaveText("Exported Calendar.");
      await list.getByRole("button", { name: "Done", exact: true }).click();
    });
  },
});
