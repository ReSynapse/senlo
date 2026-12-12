import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { accountSecurityLocal } from "../lib/account-security-local.ts";

let fixture: ReturnType<typeof accountSecurityLocal> | null = null;
export default defineFlow({
  name: "passkeys",
  description:
    "A new verified account re-enters its password to make a passkey its sign-in protection, signs in with it without a password, answers the second step after a password with it, approves a sensitive action with it and cannot remove its only key (ADR 0234). Chromium's virtual authenticator stands in for the device; local SQL ages the recent-factor window. Not hosted, Safari or installed-native evidence.",
  trace: false,
  expected: {
    responses: [{ status: 403, path: /^\/api\/account-security\/(?:recovery-codes|step-up)$/ }],
    console: [/status of 403.*\/api\/account-security\/(?:recovery-codes|step-up)/],
  },
  async prepareLocal(_baseUrl, local) {
    fixture = accountSecurityLocal(local.localStateDir);
    await fixture.initialize();
  },
  async run({ page, step, uniqueEmail, mailbox, note }) {
    if (!fixture) throw new Error("Passkeys need an isolated local run, never --base-url.");
    const local = fixture,
      email = uniqueEmail("passkeys"),
      password = "passkey-flow-password-1234";
    // A platform authenticator that verifies its user: a passkey on this device.
    const devtools = await page.context().newCDPSession(page);
    await devtools.send("WebAuthn.enable");
    const { authenticatorId } = await devtools.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const credentials = async () =>
      (await devtools.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length;
    const protectedCopy = page.getByText("Two-factor authentication protects this account.");
    const keys = page.getByRole("list", { name: "Passkeys and security keys", exact: true });

    await step("a verified account can choose a passkey as its sign-in protection", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Passkey Person");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      const verification = await mailbox(email, "verify-email");
      await page.goto(verification.link);
      await page.goto("/account-security");
      await expect(page.getByText(/Two-step sign-in is optional/)).toBeVisible();
      await page.getByRole("button", { name: "Set up a passkey", exact: true }).click();
      // The password is asked for in this add itself, never taken from the sign-in.
      await expect(page.getByText(/Enter your password to set up a passkey/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
      expect(await credentials()).toBe(0);
    });

    await step("recovery codes are saved before the passkey is created", async () => {
      await page.getByLabel("Current password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Create your passkey or security key", exact: true }),
      ).toBeVisible();
      await expect(
        page
          .getByRole("list", { name: "Offline recovery codes", exact: true })
          .getByRole("listitem"),
      ).toHaveCount(10);
      const create = page.getByRole("button", { name: "Create passkey", exact: true });
      await expect(create).toBeDisabled();
      await page
        .getByRole("checkbox", { name: "I saved these codes somewhere safe", exact: true })
        .check();
      await page
        .getByLabel("Name, such as the device it lives on", { exact: true })
        .fill("Test laptop");
      await create.click();
      await expect(protectedCopy).toBeVisible();
      await expect(keys.getByText("Test laptop")).toBeVisible();
      await expect(keys.getByText(/Passkey on one device or key/)).toBeVisible();
      await expect(
        page.getByRole("list", { name: "Offline recovery codes", exact: true }),
      ).toHaveCount(0);
      // No authenticator app exists, so the page offers to add one rather than replace it.
      await expect(
        page.getByRole("button", { name: "Add authenticator app", exact: true }),
      ).toBeVisible();
      expect(await credentials()).toBe(1);
      const status = (await (await page.request.get("/api/account-security")).json()) as {
        state: string;
        authenticatorApp: boolean;
        passkeys: number;
      };
      expect(status).toMatchObject({ state: "assured", authenticatorApp: false, passkeys: 1 });
    });

    await step("the sign-in page offers a passkey beside the password form", async () => {
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.goto("/sign-in");
      await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Sign in with a passkey", exact: true }),
      ).toBeVisible();
    });

    await step("the passkey signs in without a password", async () => {
      await page.getByRole("button", { name: "Sign in with a passkey", exact: true }).click();
      await expect(page).toHaveURL(/\/app$/);
      await expect(page.getByRole("heading", { name: "Your inbox is empty" })).toBeVisible();
    });

    const useKey = page.getByRole("button", { name: "Use a passkey or security key", exact: true });
    await step(
      "after a password the second step offers the passkey and no code field",
      async () => {
        await page.goto("/account-security");
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.goto("/sign-in");
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(useKey).toBeVisible();
        await expect(
          page.getByRole("textbox", { name: "Authenticator code", exact: true }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Use an offline recovery code", exact: true }),
        ).toBeVisible();
      },
    );

    await step("the passkey completes the second step", async () => {
      await useKey.click();
      await expect(page.getByRole("heading", { name: "Your inbox is empty" })).toBeVisible();
    });

    const dialog = page.getByRole("dialog", { name: "Confirm your action", exact: true });
    await step("a sensitive action outside the recent window asks for the passkey", async () => {
      await page.goto("/account-security");
      await expect(protectedCopy).toBeVisible();
      await expect(keys.getByText("Test laptop")).toBeVisible();
      // Outside the five-minute window the server asks for a fresh proof.
      await local.expireRecentFactor(email);
      await page.getByRole("button", { name: "Replace recovery codes", exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("textbox", { name: "Authenticator code", exact: true }),
      ).toHaveCount(0);
      await expect(
        dialog.getByRole("button", { name: "Use a passkey or security key" }),
      ).toBeVisible();
    });

    await step("the passkey approves the action and new recovery codes appear", async () => {
      await dialog
        .getByRole("button", { name: "Use a passkey or security key", exact: true })
        .click();
      await expect(dialog).toBeHidden();
      await expect(
        page
          .getByRole("list", { name: "Offline recovery codes", exact: true })
          .getByRole("listitem"),
      ).toHaveCount(10);
      await page
        .getByRole("checkbox", { name: "I saved these codes somewhere safe", exact: true })
        .check();
      await page.getByRole("button", { name: "Done saving codes", exact: true }).click();
    });

    await step("the key can be renamed and the only key cannot be removed", async () => {
      await keys.getByRole("button", { name: "Rename", exact: true }).click();
      await keys.getByLabel("Name", { exact: true }).fill("Work laptop");
      await keys.getByRole("button", { name: "Save", exact: true }).click();
      await expect(keys.getByText("Work laptop")).toBeVisible();
      await expect(keys.getByRole("button", { name: "Remove", exact: true })).toBeDisabled();
      await expect(page.getByText(/This key is your only sign-in protection/)).toBeVisible();
      const listed = (await (await page.request.get("/api/account-security/passkeys")).json()) as {
        passkeys: { name: string }[];
      };
      expect(listed.passkeys.map((item) => item.name)).toEqual(["Work laptop"]);
    });
    note(
      "Local synthetic account, captured verification and Chromium's virtual authenticator. Real devices, Safari, hosted mail.example.org and the native app remain separate evidence.",
    );
  },
});
