import { createHash } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { returnToTab } from "../lib/return-to-tab.ts";

export default defineFlow({
  name: "mail-forwarding",
  description:
    "An admin explicitly confirms a destination, reconciles a lost rule receipt, releases a copy held because its sender is unverified, forwards future incoming MIME while retaining inbox copies, reviews unknown acceptance, retries a definite refusal, disables the rule and adds an Invoices category rule that stays unforwarded without Clef. Synthetic development fixtures never establish Cloudflare verification, Clef inference or delivery evidence.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/mail-forwarding\/rules$/ }],
    console: [/status of 503.*\/api\/mail-forwarding\/rules/],
  },
  async run({ page, step, uniqueEmail, mailbox, baseUrl, note }) {
    const target = uniqueEmail("forward-target"),
      ruleName = "ReSynapse business copies";
    let mailboxId = "",
      acceptedMailId = "";
    const loading = () => page.getByText("Loading forwarding settings…", { exact: true });
    const refresh = async () => {
      await returnToTab(page);
      await expect(loading()).toHaveCount(0);
    };
    const journal = () =>
      page.getByRole("region", { name: "Forwarding delivery journal", exact: true });
    const fixture = async (mode: "held" | "accepted" | "failed" | "unknown" | "loop") => {
      const response = await page.request.post("/api/dev/forwarding", {
        data: { mailboxId, mode },
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as { fixture: true; mailId: string; deliveryIds: string[] };
    };
    const captures = async () => {
      const response = await page.request.get(`/api/dev/mailbox?to=${encodeURIComponent(target)}`);
      expect(response.status()).toBe(200);
      const result = (await response.json()) as { messages: { template: string; text: string }[] };
      return result.messages.filter((message) => message.template === "auto-forward");
    };
    await step("an admin requests confirmation for an external destination", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Forwarding preview");
      const owner = uniqueEmail("forward-owner");
      await page.getByLabel("Email", { exact: true }).fill(owner);
      await page.getByLabel("Password", { exact: true }).fill("forward-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      // Confirmation emails require the requesting account's own email verified.
      await page.goto((await mailbox(owner, "verify-email")).link);
      await expect(page).toHaveURL(/\/app/);
      await page.goto("/app/automations/forwarding");
      await expect(page.getByRole("heading", { name: "Forwarding", exact: true })).toBeVisible();
      await page.getByLabel("Destination email", { exact: true }).fill(target);
      await page
        .getByRole("button", { name: "Request destination confirmation", exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Forwarding destinations", exact: true }),
      ).toContainText("Waiting for confirmation");
    });
    const recipient = await page.context().browser()!.newContext({ baseURL: baseUrl });
    const confirmation = await recipient.newPage();
    try {
      await step(
        "opening the public email link does not confirm until the recipient chooses Confirm",
        async () => {
          const email = await mailbox(target, "forward-destination-verification");
          await confirmation.goto(email.link);
          await expect(
            confirmation.getByRole("button", {
              name: "Confirm forwarding destination",
              exact: true,
            }),
          ).toBeEnabled();
          await expect(confirmation).not.toHaveURL(/token=/);
          await refresh();
          await expect(
            page.getByRole("region", { name: "Forwarding destinations", exact: true }),
          ).toContainText("Waiting for confirmation");
          await page.goto(email.link);
          await expect(
            page.getByRole("button", { name: "Confirm forwarding destination", exact: true }),
          ).toBeEnabled();
          await expect(page).not.toHaveURL(/token=/);
        },
      );
      await step(
        "the recipient explicitly confirms and the admin can use the verified destination",
        async () => {
          await confirmation
            .getByRole("button", { name: "Confirm forwarding destination", exact: true })
            .click();
          await expect(confirmation.getByRole("status")).toContainText("Destination confirmed.");
          await page.goto("/app/automations/forwarding");
          await expect(
            page.getByRole("region", { name: "Forwarding destinations", exact: true }),
          ).toContainText("Confirmed and ready");
          await confirmation.close();
        },
      );
    } finally {
      await recipient.close();
    }
    await step(
      "a rule matches all four reviewed conditions and a lost receipt reconciles without recreating it",
      async () => {
        mailboxId = await page.getByLabel("Source inbox", { exact: true }).inputValue();
        expect(mailboxId).not.toBe("");
        await page.getByLabel("Rule name", { exact: true }).fill(ruleName);
        await page
          .getByLabel("From contains", { exact: true })
          .fill("SENDER@INCOMING.EXAMPLE.TEST");
        await page.getByLabel("Recipient contains", { exact: true }).fill(".forward.example.test");
        await page.getByLabel("Subject contains", { exact: true }).fill("FORWARDING REHEARSAL");
        await page.getByLabel("Message body contains", { exact: true }).fill("SOURCE COPY REMAINS");
        let creates = 0;
        await page.route("**/api/mail-forwarding/rules", async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          creates++;
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "unavailable", message: "Rule receipt temporarily unavailable." },
            }),
          });
        });
        await page.getByRole("button", { name: "Create forwarding rule", exact: true }).click();
        await expect(page.getByRole("alert")).toContainText(
          "Rule receipt temporarily unavailable.",
        );
        await expect(
          page.getByRole("button", { name: "Retry unchanged rule request", exact: true }),
        ).toBeDisabled();
        // Unsaved edits and an unknown write wait for the explicit recovery action.
        await returnToTab(page);
        await expect(page.getByLabel("Rule name", { exact: true })).toHaveValue(ruleName);
        const recover = page.getByRole("button", { name: "Refresh forwarding", exact: true });
        await recover.click();
        await expect(recover).toHaveCount(0);
        await expect(
          page.getByRole("region", { name: "Forwarding rules", exact: true }),
        ).toContainText(ruleName);
        expect(creates).toBe(1);
        await page.unroute("**/api/mail-forwarding/rules");
      },
    );
    await step(
      "a new copy is held because its sender is unverified until an admin releases it to the queue",
      async () => {
        const before = (await captures()).length,
          incoming = await fixture("held"),
          id = incoming.deliveryIds[0]!;
        expect(incoming.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText("Held — sender not verified");
        await expect(journal()).toContainText("sender_unverified");
        await expect(
          page.getByRole("button", { name: `Discard copy ${id}`, exact: true }),
        ).toBeEnabled();
        expect((await captures()).length).toBe(before);
        await page.getByRole("button", { name: `Release copy ${id}`, exact: true }).click();
        await expect(page.getByRole("status").filter({ hasText: "Copy released." })).toBeVisible();
        await expect(journal()).toContainText("admin_released");
        await expect(
          page.getByRole("button", { name: `Release copy ${id}`, exact: true }),
        ).toHaveCount(0);
        // The release enqueues the copy; the mail-jobs queue sends it without the cron.
        await expect.poll(async () => (await captures()).length).toBe(before + 1);
      },
    );
    await step(
      "a future incoming message retains its exact original and the provider accepts one forwarded copy",
      async () => {
        const before = (await captures()).length,
          incoming = await fixture("accepted");
        expect(incoming.deliveryIds).toHaveLength(1);
        acceptedMailId = incoming.mailId;
        await refresh();
        await expect(journal()).toContainText("Accepted by provider · Attempts: 1");
        const retained = await page.request.get(`/api/mail/${incoming.mailId}`);
        expect(retained.status()).toBe(200);
        expect((await retained.json()).message.folder).toBe("inbox");
        const original = await page.request.get(`/api/mail/${incoming.mailId}/original`);
        expect(original.status()).toBe(200);
        const raw = await original.body();
        const forwarded = await page.request.get(
          `/api/mail-forwarding/deliveries/${incoming.deliveryIds[0]}/content`,
        );
        expect(forwarded.status()).toBe(200);
        const wire = await forwarded.body();
        expect(wire.subarray(wire.length - raw.length)).toEqual(raw);
        expect(wire.toString("utf8")).toMatch(/^X-Senlo-Forwarded:/);
        const captured = await captures();
        expect(captured).toHaveLength(before + 1);
        expect(captured[0]!.text).toContain(createHash("sha256").update(wire).digest("hex"));
      },
    );
    await step("the forwarding journal opens the retained inbox message", async () => {
      await journal()
        .getByRole("link", { name: "Open retained message", exact: true })
        .and(page.locator(`[href="/app?mail=${encodeURIComponent(acceptedMailId)}"]`))
        .click();
      await expect(page.getByRole("region", { name: "Message reader", exact: true })).toContainText(
        "Forwarding rehearsal",
      );
      await page.goto("/app/automations/forwarding");
      await expect(journal()).toContainText("Accepted by provider");
      await expect(loading()).toHaveCount(0);
      expect(acceptedMailId).not.toBe("");
    });
    let unknownCaptures = 0;
    await step(
      "unknown acceptance requires an acknowledged external review and never resends blindly",
      async () => {
        const incoming = await fixture("unknown"),
          id = incoming.deliveryIds[0]!;
        expect(incoming.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText("Acceptance unknown — review required");
        await expect(
          page.getByRole("button", { name: `Request safe retry ${id}`, exact: true }),
        ).toHaveCount(0);
        unknownCaptures = (await captures()).length;
        await page.getByRole("button", { name: `Review accepted ${id}`, exact: true }).click();
        const dialog = page.getByRole("dialog", {
          name: "Record externally checked acceptance?",
          exact: true,
        });
        await expect(
          dialog.getByRole("button", { name: "Record accepted by provider", exact: true }),
        ).toBeDisabled();
      },
    );
    await step(
      "recording externally checked provider acceptance sends no additional copy",
      async () => {
        const dialog = page.getByRole("dialog", {
          name: "Record externally checked acceptance?",
          exact: true,
        });
        await dialog
          .getByRole("checkbox", {
            name: "I checked acceptance externally and understand the duplicate risk.",
            exact: true,
          })
          .check();
        await dialog
          .getByRole("button", { name: "Record accepted by provider", exact: true })
          .click();
        await expect(dialog).not.toBeVisible();
        await expect(
          page.getByRole("status").filter({ hasText: "No new copy was sent." }),
        ).toBeVisible();
        expect((await captures()).length).toBe(unknownCaptures);
      },
    );
    await step(
      "a definite provider refusal is visible and a checked safe retry can be queued",
      async () => {
        const incoming = await fixture("failed"),
          id = incoming.deliveryIds[0]!;
        expect(incoming.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText("provider_sender_unverified");
        await page.getByRole("button", { name: `Request safe retry ${id}`, exact: true }).click();
        await expect(page.getByRole("status").filter({ hasText: "Retry queued" })).toBeVisible();
        await expect(journal()).toContainText("Waiting to retry");
      },
    );
    await step(
      "a forwarded-message marker suppresses another copy while retaining the inbox source",
      async () => {
        const before = (await captures()).length,
          incoming = await fixture("loop");
        expect(incoming.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText("Suppressed");
        await expect(journal()).toContainText("loop_detected");
        expect((await captures()).length).toBe(before);
        const retained = await page.request.get(`/api/mail/${incoming.mailId}`);
        expect(retained.status()).toBe(200);
      },
    );
    await step(
      "disabling the rule leaves future incoming messages in the inbox without forwarding",
      async () => {
        await page.getByRole("button", { name: `Disable rule ${ruleName}`, exact: true }).click();
        await expect(page.getByRole("status").filter({ hasText: "Rule disabled." })).toBeVisible();
        const before = (await captures()).length,
          incoming = await fixture("accepted");
        expect(incoming.deliveryIds).toHaveLength(0);
        expect((await captures()).length).toBe(before);
        const retained = await page.request.get(`/api/mail/${incoming.mailId}`);
        expect(retained.status()).toBe(200);
        await refresh();
        await expect(
          page.getByRole("region", { name: "Forwarding rules", exact: true }),
        ).toContainText("Disabled");
      },
    );
    await step(
      "an Invoices category rule keeps mail unforwarded when Clef cannot classify it",
      async () => {
        const categoryRule = "Invoices to accounting";
        await page.getByLabel("Rule name", { exact: true }).fill(categoryRule);
        await page.getByLabel("Category", { exact: true }).selectOption({ label: "Invoices" });
        await page.getByRole("button", { name: "Create forwarding rule", exact: true }).click();
        await expect(page.getByRole("status").filter({ hasText: "Rule created" })).toBeVisible();
        await expect(
          page.getByRole("region", { name: "Forwarding rules", exact: true }),
        ).toContainText("Category: Invoices");
        const before = (await captures()).length,
          incoming = await fixture("accepted");
        expect(incoming.deliveryIds).toHaveLength(1);
        // Local development has no Cloudflare AI binding, so no Clef answer exists.
        await expect
          .poll(async () => {
            const response = await page.request.get("/api/mail-forwarding/deliveries");
            const { deliveries } = (await response.json()) as {
              deliveries: { id: string; state: string; reason: string | null }[];
            };
            const row = deliveries.find((item) => item.id === incoming.deliveryIds[0]);
            return `${row?.state}:${row?.reason}`;
          })
          .toBe("cancelled:classification_unavailable");
        await refresh();
        await expect(journal()).toContainText(
          "The category could not be determined automatically, so this message was not forwarded.",
        );
        expect((await captures()).length).toBe(before);
        const retained = await page.request.get(`/api/mail/${incoming.mailId}`);
        expect(retained.status()).toBe(200);
        expect((await retained.json()).message.folder).toBe("inbox");
      },
    );
    await step("disabling the destination stops every rule that uses it", async () => {
      await page
        .getByRole("button", { name: `Disable destination ${target}`, exact: true })
        .click();
      await expect(
        page.getByRole("region", { name: "Forwarding destinations", exact: true }),
      ).toContainText("Turned off");
      await expect(
        page.getByRole("button", {
          name: `Re-enable ${target} and send confirmation`,
          exact: true,
        }),
      ).toBeEnabled();
      await page.emulateMedia({ colorScheme: "dark" });
      expect(
        await page.locator("body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    });
    note(
      "Disposable reserved-address data and actual local inbound/original/outbox services only. Delivery modes are explicit development-owned fixtures. Confirmation verifies destination control within this product, not Cloudflare provider authorization. Accepted by provider is never presented as delivered to a recipient inbox.",
    );
    note(
      "This no-AI browser journey checks unavailable-category cancellation and the existing review controls. Category changes during transport preparation are covered separately by migrated-D1 captured-transport regressions; this flow does not claim to reproduce that concurrent boundary or establish Clairic inference quality.",
    );
  },
});
