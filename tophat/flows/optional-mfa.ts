import { expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { defineFlow } from "../lib/flow.ts";
import { accountSecurityLocal } from "../lib/account-security-local.ts";

/** RFC 6238 code for a synthetic local key; keys and codes stay in runner memory. */
function totp(key: string, counter: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const char of key) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  const input = Buffer.alloc(8);
  input.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(input).digest(),
    offset = digest[19]! & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}
let ready = false;
export default defineFlow({
  name: "optional-mfa",
  description:
    "A new verified account opens its mailbox without a factor, sees a dismissible suggestion, declines setup once, then enrolls from Account security and is asked for the code at its next sign-in (ADR 0171).",
  trace: false,
  async prepareLocal(_baseUrl, local) {
    await accountSecurityLocal(local.localStateDir).initialize();
    ready = true;
  },
  async run({ page, step, uniqueEmail, mailbox, note }) {
    if (!ready) throw new Error("Optional MFA needs an isolated local run, never --base-url.");
    const email = uniqueEmail("optional-mfa"),
      password = "optional-mfa-password-1234";
    const suggestion = page.getByText(
      "Add a passkey or authenticator app so a password alone can't open your mail.",
    );
    await step("a verified account opens its mailbox with a calm MFA suggestion", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Optional Factor");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      // Unverified accounts are asked to confirm their email first, not to add a factor.
      await expect(suggestion).toHaveCount(0);
      const verification = await mailbox(email, "verify-email");
      await page.goto(verification.link);
      await page.goto("/app");
      await expect(page.getByRole("heading", { name: "Your inbox is empty" })).toBeVisible();
      await expect(suggestion).toBeVisible();
      await expect(page.getByRole("link", { name: "Set up", exact: true })).toBeVisible();
    });
    await step("Not now hides the suggestion, also after reload", async () => {
      await page.getByRole("button", { name: "Not now", exact: true }).click();
      await expect(suggestion).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("heading", { name: "Your inbox is empty" })).toBeVisible();
      await expect(suggestion).toHaveCount(0);
    });
    await step("account security offers optional setup that can be declined", async () => {
      await page.goto("/account-security");
      await expect(
        page.getByRole("heading", { name: "Account security", exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/Two-step sign-in is optional/)).toBeVisible();
      await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
      await expect(
        page.getByText(/Add a passkey or an authenticator app, then save/),
      ).toBeVisible();
      await page.getByRole("button", { name: "Not now", exact: true }).click();
      await expect(page.getByText(/Two-step sign-in is optional/)).toBeVisible();
      const status = await page.request.get("/api/account-security");
      expect(((await status.json()) as { state: string }).state).toBe("unenrolled");
    });
    await step("optional setup enrolls the authenticator and clears its secrets", async () => {
      await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
      await page.getByLabel("Current password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Confirm password", exact: true }).click();
      await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
      const key = (
        await page.getByLabel("Authenticator setup key", { exact: true }).innerText()
      ).trim();
      expect(key).toMatch(/^[A-Z2-7]{16,}$/);
      await page
        .getByRole("checkbox", { name: "I saved these codes somewhere safe", exact: true })
        .check();
      await page
        .getByRole("textbox", { name: "Authenticator code", exact: true })
        .fill(totp(key, Math.floor(Date.now() / 30_000)));
      await page.getByRole("button", { name: "Finish authenticator setup", exact: true }).click();
      await expect(
        page.getByText("Two-factor authentication protects this account."),
      ).toBeVisible();
      await expect(page.getByLabel("Authenticator setup key", { exact: true })).toHaveCount(0);
      await expect(
        page.getByRole("list", { name: "Offline recovery codes", exact: true }),
      ).toHaveCount(0);
    });
    await step("the next sign-in asks for the authenticator", async () => {
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.goto("/sign-in");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Verify authenticator", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("textbox", { name: "Authenticator code", exact: true }),
      ).toHaveValue("");
    });
    note(
      "Local synthetic account and captured verification. Hosted enrollment and installed native remain separate evidence.",
    );
  },
});
