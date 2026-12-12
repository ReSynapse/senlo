import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "calendar-recurrence",
  description:
    "A new event repeats daily three times; one occurrence is renamed on its own, and removing all events clears the series.",
  async run({ page, step, uniqueEmail }) {
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const sync = page.getByRole("button", { name: "Edit event Daily sync", exact: true });
    await step("an event that repeats daily three times shows three occurrences", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Repeat Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("repeat"));
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      await nav("Calendar");
      await page.getByRole("button", { name: "Month", exact: true }).click();
      // The month agenda lists only the shown month, which follows the current week's
      // Monday rather than today, so the series starts on the 10th of the shown month.
      const month = (
        (await page
          .getByRole("group", { name: "Month calendar", exact: true })
          .locator(".calendar-cell:not(.outside) time")
          .first()
          .getAttribute("datetime")) ?? ""
      ).slice(0, 7);
      expect(month).toMatch(/^\d{4}-\d{2}$/);
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await page.getByLabel("Event title", { exact: true }).fill("Daily sync");
      await form.getByLabel("Starts", { exact: true }).fill(`${month}-10T10:00`);
      await form.getByLabel("Ends", { exact: true }).fill(`${month}-10T10:30`);
      await expect(form.getByRole("spinbutton", { name: /^Every/ })).toHaveCount(0);
      await form.getByRole("combobox", { name: "Repeat", exact: true }).selectOption("daily");
      await expect(form.getByRole("spinbutton", { name: /^Every/ })).toHaveValue("1");
      await form.getByRole("combobox", { name: "Ends", exact: true }).selectOption("after");
      await form.getByRole("spinbutton", { name: "Times", exact: true }).fill("3");
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(sync).toHaveCount(3);
      await expect(page.getByText("Every day, 3 times").first()).toBeVisible();
    });
    await step("renaming one occurrence asks which events and changes only that one", async () => {
      await sync.nth(1).click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      await expect(form.getByRole("combobox", { name: "Repeat", exact: true })).toHaveValue(
        "daily",
      );
      await page.getByLabel("Event title", { exact: true }).fill("Daily sync (moved)");
      await form.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(form.getByText("This event repeats. Change which events?")).toBeVisible();
      await form.getByRole("button", { name: "Back", exact: true }).click();
      await form.getByRole("button", { name: "Save changes", exact: true }).click();
      await form.getByRole("button", { name: "This event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(sync).toHaveCount(2);
      await expect(
        page.getByRole("button", { name: "Edit event Daily sync (moved)", exact: true }),
      ).toHaveCount(1);
    });
    await step("the edited occurrence no longer offers to repeat", async () => {
      await page
        .getByRole("button", { name: "Edit event Daily sync (moved)", exact: true })
        .click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      await expect(form.getByRole("combobox", { name: "Repeat", exact: true })).toHaveCount(0);
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(form).toHaveCount(0);
    });
    await step("removing all events clears the series and its edited occurrence", async () => {
      await sync.first().click();
      const form = page.getByRole("dialog", { name: "Edit event", exact: true });
      await form.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(
        form.getByText("This event repeats. Remove which events? Conversations are kept."),
      ).toBeVisible();
      await form.getByRole("button", { name: "All events", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(sync).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Edit event Daily sync (moved)", exact: true }),
      ).toHaveCount(0);
    });
  },
});
