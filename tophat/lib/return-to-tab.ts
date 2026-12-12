import type { Page } from "@playwright/test";

/**
 * The person comes back to this tab: settings pages reload their data on
 * visibility and window focus instead of offering a Refresh button
 * (`src/web/lib/use-refresh-on-return.ts`). A focused text field skips the
 * reload, so focus leaves it first, as when someone clicks back into the page.
 * Callers then wait for the outcome the reload should show.
 */
export async function returnToTab(page: Page) {
  await page.evaluate(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    // Let the reload start, so a following "loading finished" check means something.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
