import type { Locator, Page } from "@playwright/test";

/** The rail's Settings cog lists setup pages; on phones the rail opens first. */
export async function openSetting(page: Page, name: string) {
  for (const label of ["Toggle navigation", "Toggle workspace navigation"]) {
    const toggle = page.getByRole("button", { name: label, exact: true });
    if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true")
      await toggle.click();
  }
  const menu = page.getByRole("navigation", { name: "Settings", exact: true });
  if (!(await menu.isVisible()))
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  await menu.getByRole("link", { name, exact: true }).click();
}

/**
 * A sidebar app entry (Calendar, Tasks, Drive) on the mailbox or another workspace
 * page: a link, or a button for the mailbox's in-place Calendar view. Includes the
 * closed phone rail, so presence checks work on every device.
 */
export function sidebarApp(page: Page, name: string): Locator {
  const apps = page.locator('nav[aria-label="Apps"], nav[aria-label="App"]');
  return apps
    .getByRole("link", { name, exact: true, includeHidden: true })
    .or(apps.getByRole("button", { name, exact: true, includeHidden: true }));
}

/** Visible once the mailbox shell renders, on desktop (Compose) and phones (menu toggle). */
export function mailShell(page: Page): Locator {
  return page
    .getByRole("button", { name: /^(Compose|Toggle navigation)$/ })
    .filter({ visible: true })
    .first();
}
