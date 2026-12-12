import { expect, request } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "calendar-feed",
  description:
    "A person creates a private subscription address for a calendar, a signed-out client reads the calendar from it, replacing the address stops the old one and removing it ends access.",
  async run({ page, step, uniqueEmail }) {
    const email = uniqueEmail("calendar-feed");
    const list = page.getByRole("dialog", { name: "Calendars", exact: true });
    const panel = list.getByRole("group", { name: "Subscribe to Calendar", exact: true });
    /** What a calendar app sees: a fresh context with no cookies. */
    const fetchSignedOut = async (url: string) => {
      const client = await request.newContext();
      try {
        const response = await client.get(url);
        return {
          status: response.status(),
          text: await response.text(),
          headers: response.headers(),
        };
      } finally {
        await client.dispose();
      }
    };
    let first = "";
    await step("creating an address shows it once with what it reveals", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Feed Tester");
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
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await form.getByLabel("Event title", { exact: true }).fill("Feed check-in");
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await page.getByRole("button", { name: "Calendars", exact: true }).click();
      await list.getByRole("button", { name: "Subscribe to Calendar", exact: true }).click();
      await expect(panel).toContainText("Anyone who has the address can read its titles");
      await panel.getByRole("button", { name: "Create address", exact: true }).click();
      await expect(panel).toContainText("Copy it now; it is not shown again.");
      first = await panel.getByLabel("Subscription address", { exact: true }).inputValue();
      expect(first).toMatch(/\/api\/calendar-feeds\/[A-Za-z0-9_-]{43}\.ics$/);
    });
    await step("a signed-out client reads the calendar from the address", async () => {
      const feed = await fetchSignedOut(first);
      expect(feed.status).toBe(200);
      expect(feed.headers["content-type"]).toContain("text/calendar");
      expect(feed.headers["set-cookie"]).toBeUndefined();
      expect(feed.text).toContain("BEGIN:VCALENDAR");
      expect(feed.text).toContain("SUMMARY:Feed check-in");
      expect(feed.text).not.toContain("ATTENDEE");
      await panel.getByRole("button", { name: "Close", exact: true }).click();
    });
    await step("replacing the address stops the old one", async () => {
      await list.getByRole("button", { name: "Subscribe to Calendar", exact: true }).click();
      await expect(panel).toContainText("You already have a private address");
      await panel.getByRole("button", { name: "Replace address", exact: true }).click();
      const second = await panel.getByLabel("Subscription address", { exact: true }).inputValue();
      expect(second).not.toBe(first);
      expect((await fetchSignedOut(first)).status).toBe(404);
      expect((await fetchSignedOut(second)).status).toBe(200);
      await panel.getByRole("button", { name: "Close", exact: true }).click();
      first = second;
    });
    await step("removing the address ends access", async () => {
      await list.getByRole("button", { name: "Subscribe to Calendar", exact: true }).click();
      await panel.getByRole("button", { name: "Remove address", exact: true }).click();
      await expect(list.getByRole("status")).toHaveText(
        "Address removed. Apps subscribed to it stop updating.",
      );
      const gone = await fetchSignedOut(first);
      expect(gone.status).toBe(404);
      expect(gone.text).toBe("Not found.");
      await list.getByRole("button", { name: "Done", exact: true }).click();
    });
  },
});
