import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "bulk-actions",
  description:
    "Select several conversations to trash, mark or file them at once, swipe on a phone to trash a row or leave the reader, and start an automation from a category.",
  async run({ page, step, uniqueEmail }) {
    const row = (subject: string) =>
      page.getByRole("button", { name: `Read ${subject}`, exact: true });
    const check = (subject: string) =>
      page.getByRole("checkbox", { name: `Select ${subject}`, exact: true });
    const bar = page.getByRole("toolbar", {
      name: "Selected conversations",
      exact: true,
    });
    const nav = async (name: string, region = "Categories") => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page
        .getByRole("navigation", { name: region, exact: true })
        .getByRole("button", { name, exact: true })
        .click();
    };

    await step("checking a row's avatar turns the heading into a bulk bar", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Bulk Sorter");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("bulk"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail" }).click();
      await expect(row("Your week, in perspective")).toBeVisible();
      await check("Your week, in perspective").click();
      await check("A few notes from our call").click();
      await expect(bar).toBeVisible();
      await expect(bar).toContainText("2 selected");
      await expect(check("Your week, in perspective")).toHaveAttribute("aria-checked", "true");
      // Checking never opens the conversation.
      await expect(page.locator(".message-row.selected")).toHaveCount(0);
    });

    await step("trash moves every checked conversation at once; there is no Archive", async () => {
      await expect(bar.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);
      await bar.getByRole("button", { name: "Move to trash", exact: true }).click();
      await expect(row("Your week, in perspective")).toHaveCount(0);
      await expect(row("A few notes from our call")).toHaveCount(0);
      await expect(bar).toHaveCount(0);
      await expect(row("A little space to think")).toBeVisible();
    });

    await step("shift-click selects a range and files it under a category", async () => {
      await check("A little space to think").click();
      await check("Coffee next Thursday?").click({ modifiers: ["Shift"] });
      const count = Number((await bar.locator(".bulk-count").innerText()).split(" ")[0]);
      expect(count).toBeGreaterThanOrEqual(2);
      await bar.getByRole("button", { name: "Category", exact: true }).click();
      // The rail also lists Invoices; pick it from the open menu.
      await page
        .locator(".action-menu-panel:popover-open")
        .getByRole("button", { name: "Invoices", exact: true })
        .click();
      await expect(bar).toHaveCount(0);
      await expect(row("A little space to think").locator(".category-label")).toHaveText(
        "Invoices",
      );
      // Rows tag categories with a tinted chip; the only dot in a row means unread.
      await expect(row("A little space to think").locator(".category-dot")).toHaveCount(0);
    });

    await step("Select in the heading lets a row click check it", async () => {
      await page.getByRole("button", { name: "Select conversations", exact: true }).click();
      await expect(bar).toContainText("Select messages");
      await expect(bar.getByRole("button", { name: "Move to trash", exact: true })).toBeDisabled();
      await row("Coffee next Thursday?").click();
      await expect(bar).toContainText("1 selected");
      await expect(page.locator(".message-row.selected")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(bar).toHaveCount(0);
    });

    await step("mark read and Escape clear work on the selection", async () => {
      await check("The first version is ready").click();
      await expect(row("The first version is ready")).toHaveAccessibleDescription(/Unread/);
      await bar.getByRole("button", { name: "Mark read", exact: true }).click();
      await expect(row("The first version is ready")).toHaveAccessibleDescription(/^Read/);
      await check("The first version is ready").click();
      await expect(bar).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(bar).toHaveCount(0);
    });

    await step(
      "on a phone, swiping a row right trashes it and swiping the reader goes back",
      async () => {
        const size = page.viewportSize();
        await page.setViewportSize({ width: 390, height: 844 });
        // A one-finger rightward swipe, as the phone sends it.
        const swipe = async (target: ReturnType<typeof row>) => {
          const box = (await target.boundingBox())!;
          const x = box.x + 40,
            y = box.y + Math.min(box.height / 2, 60);
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          for (let i = 1; i <= 10; i++)
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: x + i * 22, y }],
            });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await cdp.detach();
        };
        await swipe(row("Coffee next Thursday?"));
        await expect(row("Coffee next Thursday?")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
        await row("The first version is ready").click();
        const reader = page.getByRole("region", { name: "Message reader" });
        await expect(reader.getByRole("button", { name: "Back to inbox" })).toBeVisible();
        await swipe(reader.locator(".message-article"));
        await expect(reader.getByRole("button", { name: "Back to inbox" })).toHaveCount(0);
        await expect(row("The first version is ready")).toBeVisible();
        if (size) await page.setViewportSize(size);
      },
    );

    await step("a category offers to automate the mail it collects", async () => {
      await nav("Invoices");
      // Forwarding is the one category automation (ADR 0250); owners see it.
      await page.getByRole("button", { name: "Automate", exact: true }).click();
      await expect(page.getByText("Archive on arrival")).toHaveCount(0);
      await page.getByRole("link", { name: "Forward to an address…", exact: true }).click();
      await expect(page).toHaveURL(/\/app\/automations\/forwarding\?category=/);
      await expect(page.getByRole("combobox", { name: "Category", exact: true })).toHaveValue(/.+/);
      await expect(
        page.getByRole("combobox", { name: "Category", exact: true }).locator("option:checked"),
      ).toHaveText("Invoices");
      await expect(page.getByLabel("Rule name", { exact: true })).toHaveValue("Forward Invoices");
    });
  },
});
