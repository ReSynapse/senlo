import { expect, type Page } from "@playwright/test";

/**
 * Steps the calendar's week view until it shows `value`'s date: `YYYY-MM-DD`,
 * a `Starts` field value, or a UTC instant (tophat runs the browser in UTC).
 *
 * Weeks start on Monday and a new event or the invitation fixture defaults to
 * tomorrow, so on a Sunday the event is in next week's view. Flows call this
 * before looking for an event they did not place in the shown week themselves.
 */
export async function showWeekOf(page: Page, value: string) {
  const day = value.slice(0, 10);
  // Phones hide the hour grid and list the week in the agenda; its dates still name the week.
  const days = page
    .getByRole("group", { name: "Week calendar", exact: true, includeHidden: true })
    .locator(".week-head time");
  for (let moves = 0; ; moves++) {
    await expect(days).toHaveCount(7);
    const shown = await days.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("datetime") ?? ""),
    );
    if (shown.includes(day)) return;
    expect(moves, `the week of ${day} is within a month of ${shown[0]}`).toBeLessThan(5);
    const name = day < shown[0]! ? "Previous week" : "Next week";
    await page.getByRole("button", { name, exact: true }).click();
    await expect(days.first()).not.toHaveAttribute("datetime", shown[0]!);
  }
}
