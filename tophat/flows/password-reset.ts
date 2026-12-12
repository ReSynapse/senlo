import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "password-reset",
  description:
    "A user who forgot their password requests a reset, follows the emailed link, sets a new password and signs in with it.",
  expected: {
    responses: [
      { status: 401, path: /^\/api\/auth\/sign-in\/email$/ },
      { status: 400, path: /^\/api\/auth\/reset-password$/ },
      { status: 400, path: /^\/api\/auth\/request-password-reset$/ },
    ],
    console: [
      /status of 401.*\/api\/auth\/sign-in\/email/,
      /status of 400.*\/api\/auth\/reset-password/,
      /status of 400.*\/api\/auth\/request-password-reset/,
    ],
  },
  async run({ page, step, uniqueEmail, mailbox }) {
    const email = uniqueEmail("reset");
    let resetLink = "";

    await step("an account exists and signs out", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name").fill("Rita Reset");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password").fill("original-password-1");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page).toHaveURL(/\/app$/);
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      const navigation = page.getByRole("button", { name: "Toggle navigation" });
      if (await navigation.isVisible()) await navigation.click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page).toHaveURL(/\/sign-in$/);
    });

    await step("a missing reset token explains how to recover and blocks submission", async () => {
      await page.goto("/reset-password");
      await expect(page.getByRole("alert")).toContainText("invalid or has expired");
      await expect(page.getByRole("button", { name: "Save password" })).toHaveCount(0);
      await page.getByRole("link", { name: "Request another link" }).click();
      await expect(page).toHaveURL(/\/forgot-password$/);
    });

    await step("an unavailable security check refuses the request and explains it", async () => {
      // Simulates Cloudflare's script not loading; the server still decides (ADR 0155).
      const challenge = "https://challenges.cloudflare.com/**";
      await page.route(challenge, (route) => route.abort("aborted"));
      try {
        await page.goto("/forgot-password");
        await expect(page.getByRole("alert")).toContainText("The security check couldn't load");
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByRole("button", { name: "Send reset link" }).click();
        await expect(
          page.getByRole("alert").filter({ hasText: "Complete the security check" }),
        ).toBeVisible();
        await expect(page.getByRole("status")).toHaveCount(0);
      } finally {
        await page.unroute(challenge);
      }
    });

    await step(
      "forgot-password confirms without revealing whether the account exists",
      async () => {
        await page.goto("/sign-in");
        await page.getByRole("link", { name: "Forgot your password?" }).click();
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByRole("button", { name: "Send reset link" }).click();
        await expect(page.getByRole("status")).toContainText(`If an account exists for ${email}`);
      },
    );

    await step("the emailed link opens the new-password form and saves it", async () => {
      const reset = await mailbox(email, "reset-password");
      resetLink = reset.link;
      // The token is in the fragment, never sent to the server, and cleared on open.
      expect(new URL(reset.link).hash).toMatch(/^#token=/);
      await page.goto(reset.link);
      await expect(page).toHaveURL(/\/reset-password$/);
      await page.getByLabel("New password").fill("brand-new-password-2");
      await page.getByRole("button", { name: "Save password" }).click();
      await expect(page.getByRole("status")).toContainText("Password changed");
    });

    await step("a consumed reset link cannot change the password again", async () => {
      // The token is in the fragment, so reopening it here would not reload the
      // page; opening the emailed link again starts a fresh document.
      await page.goto("about:blank");
      await page.goto(resetLink);
      await expect(page).toHaveURL(/\/reset-password$/);
      await page.getByLabel("New password").fill("third-password-3");
      await page.getByRole("button", { name: "Save password" }).click();
      await expect(page.getByRole("alert")).toContainText(/invalid|expired/i);
      await expect(page.getByText("Password changed")).toHaveCount(0);
    });

    await step("the old password no longer works and the new one does", async () => {
      await page.goto("/sign-in");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password").fill("original-password-1");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText(/invalid/i);
      await page.getByLabel("Password").fill("brand-new-password-2");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
    });
  },
});
