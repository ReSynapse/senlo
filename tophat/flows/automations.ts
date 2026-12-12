import { expect } from "@playwright/test";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";

const SENDER = "sender@incoming.example.test";

export default defineFlow({
  name: "automations",
  description:
    "An owner adds an automation from Settings, an endpoint address ReSynapse Mail must not call is refused, new mail from that sender is filed, starred and marked read on arrival, the reader says an automation handled it and starts one from a message, an edit that meets a change made elsewhere offers a choice, and turning it off or removing it stops it (ADR 0233, ADR 0251).",
  expected: {
    responses: [{ status: 409, path: /^\/api\/mail-filters\/[^/]+$/ }],
    console: [/status of 409.*\/api\/mail-filters\//],
  },
  async run({ page, step, uniqueEmail, note }) {
    let mailboxId = "";
    const saved = page.getByRole("region", { name: "Saved automations", exact: true }),
      editor = page.getByRole("region", { name: "Automation editor", exact: true });
    async function owned(id: string): Promise<Mail> {
      const response = await page.request.get(`/api/mail/${id}`);
      expect(response.status()).toBe(200);
      return (await response.json()).message;
    }
    async function arrive() {
      const response = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held" },
      });
      expect(response.status()).toBe(200);
      return createForwardingPreview.response.parse(await response.json()).mailId;
    }

    await step("Settings opens an empty Automations page", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Filter owner");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("mail-filters"));
      await page.getByLabel("Password", { exact: true }).fill("mail-filters-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      // Account creation and the first lazy mail route can take several seconds on a busy host.
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      await openSetting(page, "Automations");
      await expect(page).toHaveURL(/\/app\/automations$/);
      await expect(page.getByRole("heading", { name: "Automations", exact: true })).toBeVisible();
      await expect(saved).toContainText("No automations yet.");
    });

    await step("an automation needs a condition and an action before it saves", async () => {
      // The editor stays closed until New automation opens it.
      await expect(editor).toHaveCount(0);
      await page.getByRole("button", { name: "New automation", exact: true }).click();
      await expect(editor.getByLabel("Name", { exact: true })).toBeFocused();
      // Without a confirmed address, forwarding is a quiet link to set one up.
      await expect(
        editor.getByRole("link", { name: "Set up forwarding", exact: true }),
      ).toBeVisible();
      await editor.getByLabel("Name", { exact: true }).fill("Rehearsal sender");
      await editor.getByRole("button", { name: "Add automation", exact: true }).click();
      await expect(editor).toContainText("Add at least one condition.");
      await expect(editor).toContainText("Choose at least one action.");
      await expect(saved).toContainText("No automations yet.");
    });

    await step("an endpoint ReSynapse Mail must not call is refused before saving", async () => {
      await editor.getByLabel("From match", { exact: true }).selectOption("is");
      await editor.getByLabel("Sender", { exact: true }).fill(SENDER);
      await editor.getByRole("checkbox", { name: "Call an endpoint", exact: true }).check();
      const address = editor.getByLabel("Endpoint address", { exact: true });
      await address.fill("http://hooks.example.com/senlo");
      await editor.getByRole("button", { name: "Add automation", exact: true }).click();
      await expect(editor).toContainText("The address must start with https://.");
      await address.fill("https://localhost/senlo");
      await editor.getByRole("button", { name: "Add automation", exact: true }).click();
      await expect(editor).toContainText("Use a public host name.");
      await expect(saved).toContainText("No automations yet.");
      // Local development has no receiver; signed calls are covered by test/worker/automations.test.ts.
      await editor.getByRole("checkbox", { name: "Call an endpoint", exact: true }).uncheck();
    });

    await step("the saved automation reads as a sentence in the list", async () => {
      await editor.getByLabel("From match", { exact: true }).selectOption("is");
      await editor.getByLabel("Sender", { exact: true }).fill(SENDER);
      await editor.getByLabel("File under", { exact: true }).selectOption({ label: "Updates" });
      await editor.getByRole("checkbox", { name: "Mark as read", exact: true }).check();
      await editor.getByRole("checkbox", { name: "Star", exact: true }).check();
      await editor.getByRole("button", { name: "Add automation", exact: true }).click();
      await expect(page.getByText("Automation added. It acts on new mail.")).toBeVisible();
      const row = saved.getByRole("listitem").filter({ hasText: "Rehearsal sender" });
      await expect(row).toContainText(`From is ${SENDER}`);
      await expect(row).toContainText("File under Updates · Star · Mark as read");
      // Saving closes the editor; the list is what stays.
      await expect(editor).toHaveCount(0);
    });

    let filedId = "";
    await step(
      "new mail from that sender is filed, starred and marked read on arrival",
      async () => {
        filedId = await arrive();
        const message = await owned(filedId);
        expect(message.folder).toBe("inbox");
        expect(message.starred).toBe(true);
        expect(message.unread).toBe(false);
        expect(message.categoryId).not.toBeNull();
        expect(message.filterId).toBeTruthy();
        await page.goto(`/app?mail=${encodeURIComponent(filedId)}`);
        await expect(
          page.getByRole("heading", { name: "Forwarding rehearsal", exact: true }),
        ).toBeVisible();
        await expect(page.getByText("An automation handled this message.")).toBeVisible();
        await expect(page.getByLabel("Message category")).not.toHaveValue("");
        note("Local development binds no model: the automation ran without one.");
      },
    );

    await step("a message starts a new automation from its sender and subject", async () => {
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("link", { name: "Automate messages like this", exact: true }).click();
      await expect(page).toHaveURL(/\/app\/automations\?like=/);
      await expect(editor.getByLabel("Sender", { exact: true })).toHaveValue(SENDER);
      await expect(editor.getByLabel("From match", { exact: true })).toHaveValue("is");
      await expect(editor.getByLabel("Subject contains", { exact: true })).toHaveValue(
        "Forwarding rehearsal",
      );
      await expect(saved.getByRole("listitem")).toHaveCount(1);
    });

    await step(
      "an edit that meets a change made elsewhere keeps both until one is chosen",
      async () => {
        // The message preset is unsaved; a new automation has a Cancel.
        await editor.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(editor).toHaveCount(0);
        await saved.getByRole("button", { name: "Edit Rehearsal sender", exact: true }).click();
        await editor.getByLabel("Subject contains", { exact: true }).fill("rehearsal");
        // Another tab renames the automation meanwhile.
        const current = (await (await page.request.get("/api/mail-filters")).json()).filters[0];
        const { id, revision, position: _position, createdAt: _createdAt, ...body } = current;
        const renamed = await page.request.put(`/api/mail-filters/${id}`, {
          data: { ...body, name: "Renamed elsewhere", revision },
        });
        expect(renamed.status()).toBe(200);
        await editor.getByRole("button", { name: "Save automation", exact: true }).click();
        const choice = editor.getByRole("alert", {
          name: "Automation changed elsewhere",
          exact: true,
        });
        await expect(choice).toContainText("This automation was changed somewhere else.");
        await expect(choice).toContainText("Saved now: Renamed elsewhere");
        await expect(editor.getByLabel("Subject contains", { exact: true })).toHaveValue(
          "rehearsal",
        );
        await expect(
          editor.getByRole("button", { name: "Save automation", exact: true }),
        ).toBeDisabled();
        await choice.getByRole("button", { name: "Keep my changes", exact: true }).click();
        await expect(page.getByText("Automation saved.")).toBeVisible();
        const row = saved.getByRole("listitem").filter({ hasText: "Rehearsal sender" });
        await expect(row).toContainText("Subject contains rehearsal");
        await expect(saved.getByText("Renamed elsewhere")).toHaveCount(0);
      },
    );

    await step("an automation that is turned off leaves new mail alone", async () => {
      // The switch follows the saved state, so it changes once the server confirms.
      await saved.getByRole("switch", { name: "Turn Rehearsal sender off", exact: true }).click();
      await expect(page.getByText("Automation turned off.")).toBeVisible();
      const message = await owned(await arrive());
      expect(message.folder).toBe("inbox");
      expect(message.starred).toBe(false);
      expect(message.filterId ?? null).toBeNull();
      await page.reload();
      await expect(
        saved.getByRole("switch", { name: "Turn Rehearsal sender on", exact: true }),
      ).not.toBeChecked();
    });

    await step("removing the automation asks once and keeps the mail it handled", async () => {
      await saved.getByRole("button", { name: "Remove Rehearsal sender", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Remove Rehearsal sender?" });
      await expect(dialog).toContainText("Mail it already handled stays where it is.");
      await dialog.getByRole("button", { name: "Remove automation", exact: true }).click();
      await expect(page.getByText("Automation removed.")).toBeVisible();
      await expect(saved).toContainText("No automations yet.");
      expect((await owned(filedId)).starred).toBe(true);
    });
  },
});
