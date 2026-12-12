import { expect as base, type Locator } from "@playwright/test";

/**
 * Playwright's `expect`, with `toHaveValue` also reading the message editor: a
 * contenteditable field (`.message-editor`, also while read-only) whose `value` is its
 * composed text (ADR 0263). Inputs, textareas and selects keep Playwright's own check.
 */
export const expect = base.extend({
  async toHaveValue(locator: Locator, expected: string | RegExp, options?: { timeout?: number }) {
    const editor = await locator
      .evaluate((element) => element.classList.contains("message-editor"), undefined, {
        timeout: options?.timeout ?? 5_000,
      })
      .catch(() => false);
    const name = "toHaveValue";
    try {
      if (!editor) {
        const check = this.isNot ? base(locator).not : base(locator);
        await check.toHaveValue(expected, options);
      } else {
        const value = base.poll(
          () => locator.evaluate((element) => (element as unknown as { value: string }).value),
          { timeout: options?.timeout ?? 5_000 },
        );
        const check = this.isNot ? value.not : value;
        if (typeof expected === "string") await check.toBe(expected);
        else await check.toMatch(expected);
      }
      return { pass: !this.isNot, name, message: () => `${name} passed` };
    } catch (error) {
      return {
        pass: this.isNot,
        name,
        message: () => (error instanceof Error ? error.message : String(error)),
      };
    }
  },
});
