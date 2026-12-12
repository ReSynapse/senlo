import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "calendar-week",
  description:
    "The calendar opens on this week, a free hour starts an event there, an all-day event sits in its own lane, and the editor removes an event after a confirmation.",
  async run({ page, step, uniqueEmail, note }) {
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    // Phones list the week instead of drawing seven hour columns.
    let phone = false,
      today = "";
    const week = page.getByRole("group", { name: "Week calendar", exact: true });
    await step("the calendar opens on this week", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Week Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("week"));
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      await nav("Calendar");
      await expect(page.getByRole("heading", { name: "Calendar", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Week", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page.getByRole("heading", { name: "This week", exact: true })).toBeVisible();
      phone = !(await week.isVisible());
      if (!phone) await expect(week.locator(".week-day.today")).toHaveCount(1);
      today = await page.evaluate(() => {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      });
    });
    await step("a free hour starts an event at that time", async () => {
      if (phone) await page.getByRole("button", { name: "New event", exact: true }).click();
      else await week.locator(".week-column").nth(2).locator(".week-slot").nth(14).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await expect(form).toBeVisible();
      if (!phone) {
        await expect(page.getByLabel("Starts", { exact: true })).toHaveValue(/T14:00$/);
        await expect(page.getByLabel("Ends", { exact: true })).toHaveValue(/T15:00$/);
      } else {
        // New event starts tomorrow, which is next week on a Sunday: keep this week.
        await page.getByLabel("Starts", { exact: true }).fill(`${today}T14:00`);
        await page.getByLabel("Ends", { exact: true }).fill(`${today}T15:00`);
      }
      await page.getByLabel("Event title", { exact: true }).fill("Call with Ada");
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      if (!phone) await expect(week.getByRole("button", { name: /^Call with Ada/ })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Edit event Call with Ada", exact: true }),
      ).toBeVisible();
    });
    await step("an all-day event sits in the all-day lane", async () => {
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await page.getByLabel("Event title", { exact: true }).fill("Team offsite");
      await page.getByRole("checkbox", { name: "All day", exact: true }).check();
      const start = page.getByLabel("Starts", { exact: true });
      await expect(start).toHaveAttribute("type", "date");
      // Tomorrow may fall in next week, so pin the event to today.
      await start.fill(today);
      await page.getByLabel("Ends", { exact: true }).fill(today);
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      if (!phone)
        await expect(
          week.locator(".week-all-day").getByRole("button", { name: "Team offsite", exact: true }),
        ).toBeVisible();
      await expect(page.getByText(/· All day$/).first()).toBeVisible();
    });
    await step("the editor removes an event after a confirmation", async () => {
      await page.getByRole("button", { name: "Edit event Call with Ada", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      const confirm = page.getByRole("dialog", { name: "Remove Call with Ada?", exact: true });
      await form.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(confirm.getByText("Its conversation is kept.")).toBeVisible();
      await confirm.getByRole("button", { name: "Keep event", exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await form.getByRole("button", { name: "Remove", exact: true }).click();
      await confirm.getByRole("button", { name: "Remove event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Edit event Call with Ada", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Edit event Team offsite", exact: true }),
      ).toBeVisible();
    });
    await step("the month shows the all-day event and a date opens its week", async () => {
      await page.getByRole("button", { name: "Month", exact: true }).click();
      const month = page.getByRole("group", { name: "Month calendar", exact: true });
      await expect(month.getByRole("button", { name: /Team offsite/ })).toBeVisible();
      await month
        .getByRole("button", { name: /^Show the week of / })
        .nth(10)
        .click();
      await expect(page.getByRole("button", { name: "Week", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
    note(
      phone
        ? "Phone: the week is the agenda list; events start from New event."
        : "Desktop: clicked the 14:00 slot on Wednesday of the current week.",
    );
  },
});
