import type { Locator } from "@playwright/test";

/**
 * Whether the element's top and bottom edges are both the topmost thing on
 * screen: inside the reader's visible scroll area, not under its sticky
 * toolbar or an inline editor such as the reply composer.
 */
export function uncovered(target: Locator) {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    return [box.top + 2, box.bottom - 2].every((y) =>
      element.contains(document.elementFromPoint(x, y)),
    );
  });
}
