import { expect } from "@playwright/test";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { DEFAULT_CATEGORIES } from "../../src/core/category-catalog.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "category-suggestions",
  description:
    "An unsure category pick shows as a one-click suggestion in the reader, and repeated uncategorised mail suggests adding a new category that files those messages.",
  async run({ page, step, uniqueEmail, note }) {
    let mailboxId = "",
      unsureId = "";
    async function owned(id: string): Promise<Mail> {
      const response = await page.request.get(`/api/mail/${id}`);
      expect(response.status()).toBe(200);
      return (await response.json()).message;
    }
    async function arrive(suggest: "existing" | "new") {
      const response = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held", suggest },
      });
      expect(response.status()).toBe(200);
      return createForwardingPreview.response.parse(await response.json()).mailId;
    }

    await step("an unsure pick shows as a suggestion next to the category", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Category suggestions preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("category-suggest"));
      await page.getByLabel("Password", { exact: true }).fill("category-suggest-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      // Account creation and the first lazy mail route can take several seconds on a busy host.
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      unsureId = await arrive("existing");
      const message = await owned(unsureId);
      expect(message.categoryId).toBeNull();
      expect(message.suggestedCategoryId).toBeTruthy();
      await page.goto(`/app?mail=${encodeURIComponent(unsureId)}`);
      await expect(
        page.getByRole("heading", { name: "Synthetic project question", exact: true }),
      ).toBeVisible();
      await expect(page.getByLabel("Message category")).toHaveValue("");
      await expect(
        page.getByRole("button", { name: "Use suggested category Work", exact: true }),
      ).toBeVisible();
      note("The rehearsal's model answer is a fixed synthetic fixture, not Workers AI.");
    });

    await step("one click files the message under the suggestion", async () => {
      await page.getByRole("button", { name: "Use suggested category Work", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Use suggested category Work", exact: true }),
      ).toHaveCount(0);
      const message = await owned(unsureId);
      expect(message.categoryId).not.toBeNull();
      expect(message.suggestedCategoryId).toBeNull();
      await expect(page.getByLabel("Message category")).not.toHaveValue("");
    });

    await step("repeated uncategorised mail suggests a new category in the sidebar", async () => {
      await arrive("new");
      await arrive("new");
      await page.goto("/app");
      await expect(
        page.getByRole("button", { name: "Suggested category Newsletters", exact: true }),
      ).toBeVisible();
    });

    await step("the categories page explains the suggestion", async () => {
      await page
        .getByRole("button", { name: "Suggested category Newsletters", exact: true })
        .click();
      const region = page.getByRole("region", { name: "Suggested categories", exact: true });
      await expect(region).toContainText("Newsletters");
      await expect(region).toContainText("2 recent messages look like this.");
      await expect(
        region.getByRole("button", { name: "Dismiss suggestion Newsletters", exact: true }),
      ).toBeVisible();
      // A new workspace's People and Work say which subject each covers (ADR 0222).
      const defaults = page.getByRole("list", { name: "Email categories", exact: true });
      for (const entry of DEFAULT_CATEGORIES)
        await expect(
          defaults
            .getByRole("listitem")
            .filter({ has: page.getByText(entry.name, { exact: true }) })
            .getByText(entry.description, { exact: true }),
        ).toBeVisible();
    });

    await step("adding it files those messages and leaves an ordinary category", async () => {
      await page
        .getByRole("region", { name: "Suggested categories", exact: true })
        .getByRole("button", { name: "Add category Newsletters", exact: true })
        .click();
      await expect(page.getByText("Added Newsletters and filed 2 messages there.")).toBeVisible();
      await expect(
        page.getByRole("region", { name: "Suggested categories", exact: true }),
      ).toHaveCount(0);
      await expect(
        page
          .getByRole("listitem")
          .filter({ has: page.getByText("Newsletters", { exact: true }) })
          .getByText("Opens as page"),
      ).toBeVisible();
      await expect(
        page
          .getByRole("navigation", { name: "Categories", exact: true })
          .getByRole("button", { name: "Newsletters", exact: true }),
      ).toBeVisible();
    });
  },
});
