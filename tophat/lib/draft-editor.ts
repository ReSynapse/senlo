import { expect, type Page } from "@playwright/test";

/**
 * Opens the selected draft's editor. Reading a draft usually opens it already,
 * and the reader then drops its own Edit draft action, so click only when needed.
 */
export async function openDraftEditor(page: Page) {
  const editor = page.getByRole("region", { name: "Edit draft", exact: true });
  const action = page.getByRole("button", { name: "Edit draft", exact: true });
  await expect(async () => {
    if (await editor.isVisible()) return;
    await action.click({ timeout: 1000 });
    await expect(editor).toBeVisible({ timeout: 1000 });
  }).toPass();
}
