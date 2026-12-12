import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { mailShell } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "mail-gaps-composer",
  description:
    "Send a message with a file to a named person, then see them suggested while typing a new recipient (pick with the keyboard, Escape closes only the list), and forward the sent message so the forward is saved with the original's file attached.",
  async run({ page, step, uniqueEmail, mailbox }) {
    const nina = uniqueEmail("nina-files"),
      bytes = Buffer.from("Plan: lunch on Friday.\n");
    const nav = async (name: string) => {
      await expect(mailShell(page)).toBeVisible({ timeout: 15000 });
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const to = page.getByRole("combobox", { name: "To", exact: true });
    const suggestions = page.getByRole("listbox", { name: "Suggestions", exact: true });
    const forward = async () => {
      const direct = page.getByRole("button", { name: "Forward", exact: true });
      if (await direct.isVisible()) return direct.click();
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page
        .locator(".action-menu-panel:popover-open")
        .getByRole("button", { name: "Forward", exact: true })
        .click();
    };

    await step("a message with a file goes to Nina", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Composer Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("composer"));
      await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      await nav("Compose");
      await expect(to).toBeFocused();
      await to.fill(`Nina Files <${nina}>`);
      await page.getByLabel("Subject", { exact: true }).fill("Plans with a file");
      await page.getByLabel("Message", { exact: true }).fill("The plan is attached.");
      await page.getByRole("button", { name: "Attach files", exact: true }).click();
      await expect(page.getByRole("region", { name: "Edit draft", exact: true })).toBeVisible();
      await expect(page.getByLabel("Attach a file", { exact: true })).toBeEnabled();
      await page.getByLabel("Attach a file", { exact: true }).setInputFiles({
        name: "plan.txt",
        mimeType: "text/plain",
        buffer: bytes,
      });
      await expect(
        page.getByRole("button", { name: "Download plan.txt", exact: true }),
      ).toBeEnabled();
      await page.getByRole("button", { name: "Send to local outbox", exact: true }).click();
      expect((await mailbox(nina, "user-message", { requireLink: false })).subject).toBe(
        "Plans with a file",
      );
    });

    await step("typing a name suggests the person as Name · address", async () => {
      await nav("Compose");
      await expect(to).toBeFocused();
      await to.pressSequentially("ni");
      await expect(suggestions).toBeVisible();
      const option = suggestions.getByRole("option", { name: `Nina Files · ${nina}` });
      await expect(option).toHaveAttribute("aria-selected", "true");
      await expect(to).toHaveAttribute("aria-expanded", "true");
      await expect(to).toHaveAttribute("aria-activedescendant", (await option.getAttribute("id"))!);
    });

    await step("Enter picks the person; Escape closes only the list", async () => {
      await to.press("Enter");
      await expect(to).toHaveValue(`Nina Files <${nina}>, `);
      await expect(suggestions).toBeHidden();
      await to.pressSequentially("nina");
      await expect(suggestions).toBeHidden();
      await to.fill("");
      await to.pressSequentially("files");
      await expect(suggestions.getByRole("option")).toHaveCount(1);
      await to.press("Escape");
      await expect(suggestions).toBeHidden();
      await expect(to).toBeVisible();
      await expect(to).toHaveValue("files");
      await to.fill("");
    });

    await step("forward is saved with the original's file attached", async () => {
      await nav("Sent");
      await page.getByRole("button", { name: "Read Plans with a file", exact: true }).click();
      await forward();
      await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(
        "Fwd: Plans with a file",
      );
      const file = page.getByRole("button", { name: "Download plan.txt", exact: true });
      await expect(file).toBeVisible({ timeout: 15000 });
      await expect(page.getByText("Attached the original's file.", { exact: true })).toBeVisible();
      await expect(page.locator(".save-state")).toHaveText("Saved");
      const download = page.waitForEvent("download");
      await file.click();
      const saved = await download;
      expect(saved.suggestedFilename()).toBe("plan.txt");
    });
  },
});
