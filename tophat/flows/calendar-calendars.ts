import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { showWeekOf } from "../lib/show-week.ts";

export default defineFlow({
  name: "calendar-calendars",
  description:
    "An owner adds a coloured calendar, puts an event in it, moves the event to another calendar, hides a calendar for themselves and removes one while its events stay.",
  async run({ page, step, uniqueEmail }) {
    const email = uniqueEmail("calendars");
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const list = page.getByRole("dialog", { name: "Calendars", exact: true });
    const agenda = page.locator(".agenda-row");
    let starts = "";
    await step("the Calendars list starts with the built-in calendar and adds one", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Calendar Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      await nav("Calendar");
      await page.getByRole("button", { name: "Calendars", exact: true }).click();
      await expect(list.getByRole("checkbox", { name: "Calendar", exact: true })).toBeChecked();
      await list.getByLabel("New calendar", { exact: true }).fill("Team");
      await list
        .getByRole("radiogroup", { name: "New calendar colour", exact: true })
        .getByRole("radio", { name: "Green", exact: true })
        .click();
      await list.getByRole("button", { name: "Add calendar", exact: true }).click();
      await expect(list.getByRole("status")).toHaveText("Calendar added.");
      await expect(list.getByRole("checkbox", { name: "Team", exact: true })).toBeChecked();
    });
    await step("the built-in calendar can be renamed and recoloured", async () => {
      await list.getByRole("button", { name: "Rename Calendar", exact: true }).click();
      await list.getByLabel("Calendar name", { exact: true }).fill("Studio");
      await list
        .getByRole("radiogroup", { name: "Calendar colour", exact: true })
        .getByRole("radio", { name: "Amber", exact: true })
        .click();
      await list.getByRole("button", { name: "Save", exact: true }).click();
      await expect(list.getByRole("checkbox", { name: "Studio", exact: true })).toBeChecked();
      await list.getByRole("button", { name: "Done", exact: true }).click();
      await expect(list).toHaveCount(0);
    });
    await step("a new event chooses its calendar and shows that calendar's name", async () => {
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await form.getByLabel("Event title", { exact: true }).fill("Team sync");
      await expect(form.getByRole("combobox", { name: "Calendar", exact: true })).toHaveValue(
        "default",
      );
      await form
        .getByRole("combobox", { name: "Calendar", exact: true })
        .selectOption({ label: "Team" });
      starts = await form.getByLabel("Starts", { exact: true }).inputValue();
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await showWeekOf(page, starts);
      await expect(agenda.filter({ hasText: "Team sync" }).locator(".agenda-calendar")).toHaveText(
        "Team",
      );
    });
    await step("editing moves the event to another calendar", async () => {
      await page.getByRole("button", { name: "Edit event Team sync", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      await expect(form.getByRole("combobox", { name: "Calendar", exact: true })).not.toHaveValue(
        "default",
      );
      await form
        .getByRole("combobox", { name: "Calendar", exact: true })
        .selectOption({ label: "Studio" });
      await form.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(agenda.filter({ hasText: "Team sync" }).locator(".agenda-calendar")).toHaveText(
        "Studio",
      );
    });
    await step(
      "hiding a calendar hides its events for this person, and showing brings them back",
      async () => {
        await page.getByRole("button", { name: "Calendars", exact: true }).click();
        await list.getByRole("checkbox", { name: "Studio", exact: true }).uncheck();
        await list.getByRole("button", { name: "Done", exact: true }).click();
        await expect(agenda.filter({ hasText: "Team sync" })).toHaveCount(0);
        await page.reload();
        await page.waitForSelector("#mail-navigation", { state: "attached" });
        await nav("Calendar");
        await showWeekOf(page, starts);
        await page.getByRole("button", { name: "Calendars", exact: true }).click();
        await expect(list.getByRole("checkbox", { name: "Studio", exact: true })).not.toBeChecked();
        await list.getByRole("checkbox", { name: "Studio", exact: true }).check();
        await list.getByRole("button", { name: "Done", exact: true }).click();
        await expect(agenda.filter({ hasText: "Team sync" })).toHaveCount(1);
      },
    );
    await step("removing a calendar keeps its events in the default calendar", async () => {
      await page.getByRole("button", { name: "Edit event Team sync", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      await form
        .getByRole("combobox", { name: "Calendar", exact: true })
        .selectOption({ label: "Team" });
      await form.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(form).toHaveCount(0);
      await page.getByRole("button", { name: "Calendars", exact: true }).click();
      await list.getByRole("button", { name: "Remove Team", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "Remove Team?", exact: true });
      await expect(confirm.getByText("Its events stay and move to Studio.")).toBeVisible();
      await confirm.getByRole("button", { name: "Remove calendar", exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(list.getByRole("status")).toHaveText(
        "Calendar removed. Its event is now in Studio.",
      );
      await expect(list.getByRole("checkbox", { name: "Team", exact: true })).toHaveCount(0);
      await list.getByRole("button", { name: "Done", exact: true }).click();
      await expect(agenda.filter({ hasText: "Team sync" })).toHaveCount(1);
      // With one calendar left, events no longer name it.
      await expect(agenda.filter({ hasText: "Team sync" }).locator(".agenda-calendar")).toHaveCount(
        0,
      );
    });
  },
});
