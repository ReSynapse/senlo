import { expect, type Page } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";

const ENTRIES: [name: string, url: RegExp][] = [
  ["Domains", /\/app(\?view=domains)?$/],
  ["Import / export", /\/app\/mail-transfer$/],
  ["Automations", /\/app\/automations$/],
  ["Agents", /\/app(\?view=agents)?$/],
  ["Account security", /\/account-security$/],
];

/** Marks the document and the rail node; a reload or a remounted rail drops the mark. */
async function mark(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { senloMark?: boolean }).senloMark = true;
    const rail = document.getElementById("mail-navigation") as
      | (HTMLElement & { senloMark?: boolean })
      | null;
    if (rail) rail.senloMark = true;
  });
}
async function sameDocument(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as { senloMark?: boolean }).senloMark === true &&
      (document.getElementById("mail-navigation") as (HTMLElement & { senloMark?: boolean }) | null)
        ?.senloMark === true,
  );
}
async function openRail(page: Page) {
  const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
  if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true")
    await toggle.click();
}

export default defineFlow({
  name: "settings-navigation",
  description:
    "Every Settings entry opens inside the mailbox shell without reloading the document or swapping the rail; rail actions return to the mailbox.",
  async run({ page, step, uniqueEmail, note }) {
    const rail = page.locator("#mail-navigation");

    await step("sign up into the mailbox", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Settings walker");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("settings-navigation"));
      await page.getByLabel("Password", { exact: true }).fill("settings-navigation-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Read A little space to think", exact: true }),
      ).toBeVisible();
      await mark(page);
    });

    // Team is hidden in the beta (showRoute), so Automations is the second start.
    for (const start of ["Inbox", "Automations"]) {
      await step(`every Settings entry from ${start} keeps the document and the rail`, async () => {
        for (const [entry, url] of ENTRIES) {
          if (start === "Automations") await openSetting(page, "Automations");
          else {
            await openRail(page);
            await rail.getByRole("button", { name: "Inbox", exact: true }).click();
          }
          await openSetting(page, entry);
          await expect(page).toHaveURL(url);
          await expect(rail).toBeAttached();
          expect(
            await sameDocument(page),
            `${start} → ${entry} reloaded the page or the rail`,
          ).toBe(true);
          note(`${start} → ${entry}: same document and rail node`);
        }
      });
    }

    await step("Account security opens in the shell with the cog marked", async () => {
      await expect(
        page.getByRole("heading", { name: "Account security", exact: true }),
      ).toBeVisible();
      await openRail(page);
      await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveClass(
        /is-here/,
      );
      await expect(rail.getByRole("button", { name: "Inbox", exact: true })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    });

    await step("rail actions on a page return to the mailbox", async () => {
      await openSetting(page, "Import / export");
      await openRail(page);
      await rail.getByRole("button", { name: "Calendar", exact: true }).click();
      // The mailbox writes its view into the address once it opens (lib/reader-url.ts).
      await expect(page).toHaveURL(/\/app(\?view=calendar)?$/);
      await openRail(page);
      await expect(rail.getByRole("button", { name: "Calendar", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await openSetting(page, "Automations");
      await openRail(page);
      await rail.getByRole("button", { name: "Inbox", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Read A little space to think", exact: true }),
      ).toBeVisible();
      expect(await sameDocument(page)).toBe(true);
    });

    await step("a direct Account security visit stays standalone until Open inbox", async () => {
      await page.goto("/account-security");
      await expect(
        page.getByRole("heading", { name: "Account security", exact: true }),
      ).toBeVisible();
      await expect(rail).toHaveCount(0);
      await mark(page);
      await page.getByRole("link", { name: "Open inbox", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      await expect(rail).toBeAttached();
      expect(
        await page.evaluate(() => (window as unknown as { senloMark?: boolean }).senloMark),
      ).toBe(true);
    });
  },
});
