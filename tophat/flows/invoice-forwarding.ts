import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { returnToTab } from "../lib/return-to-tab.ts";

export default defineFlow({
  name: "invoice-forwarding",
  description:
    "Save an exact invoice condition, recover a lost preview receipt, inspect source quotes and keep missing totals unforwarded; synthetic live matches require review before captured delivery.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/mail-forwarding\/rules\/[^/]+\/preview$/ }],
    console: [/status of 503.*\/api\/mail-forwarding\/rules\/[^/]+\/preview/],
  },
  async run({ page, step, uniqueEmail, mailbox, baseUrl, note }) {
    const target = uniqueEmail("invoice-target"),
      name = "Large EUR invoices";
    let mailboxId = "",
      sourceId = "",
      missingId = "";
    const refresh = async () => {
      await returnToTab(page);
      await expect(page.getByText("Loading forwarding settings…", { exact: true })).toHaveCount(0);
    };
    const journal = () =>
      page.getByRole("region", { name: "Forwarding delivery journal", exact: true });
    const preview = () => page.getByRole("region", { name: "Invoice rule preview", exact: true });
    const fixture = async (invoice: "match" | "missing", mode: "held" | "accepted" = "held") => {
      const response = await page.request.post("/api/dev/forwarding", {
        data: { mailboxId, invoice, mode },
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as { mailId: string; deliveryIds: string[] };
    };
    const captures = async () => {
      const response = await page.request.get(`/api/dev/mailbox?to=${encodeURIComponent(target)}`);
      expect(response.status()).toBe(200);
      return ((await response.json()) as { messages: { template: string }[] }).messages.filter(
        (row) => row.template === "auto-forward",
      );
    };
    await step("the owner confirms an external destination for invoice copies", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Invoice rehearsal");
      const owner = uniqueEmail("invoice-owner");
      await page.getByLabel("Email", { exact: true }).fill(owner);
      await page.getByLabel("Password", { exact: true }).fill("invoice-rehearsal-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      // Confirmation emails require the requesting account's own email verified.
      await page.goto((await mailbox(owner, "verify-email")).link);
      await expect(page).toHaveURL(/\/app/);
      await page.goto("/app/automations/forwarding");
      await page.getByLabel("Destination email", { exact: true }).fill(target);
      await page
        .getByRole("button", { name: "Request destination confirmation", exact: true })
        .click();
      const email = await mailbox(target, "forward-destination-verification");
      const recipient = await page.context().browser()!.newContext({ baseURL: baseUrl });
      try {
        const confirm = await recipient.newPage();
        await confirm.goto(email.link);
        await confirm
          .getByRole("button", { name: "Confirm forwarding destination", exact: true })
          .click();
        await expect(confirm.getByRole("status")).toContainText("Destination confirmed.");
      } finally {
        await recipient.close();
      }
      await refresh();
      await expect(
        page.getByRole("region", { name: "Forwarding destinations", exact: true }),
      ).toContainText("Confirmed and ready");
    });
    await step(
      "a saved rule requires a literal EUR invoice total greater than 1000.00",
      async () => {
        mailboxId = await page.getByLabel("Source inbox", { exact: true }).inputValue();
        expect(mailboxId).not.toBe("");
        // This message predates the rule. Analysis must never manufacture a copy.
        const source = await fixture("match");
        sourceId = source.mailId;
        expect(source.deliveryIds).toEqual([]);
        await page.getByLabel("Rule name", { exact: true }).fill(name);
        await page.getByRole("checkbox", { name: "Require an invoice total", exact: true }).check();
        await page.getByLabel("Invoice comparison", { exact: true }).selectOption("gt");
        await page.getByLabel("Invoice currency", { exact: true }).selectOption("EUR");
        await page.getByLabel("Invoice amount", { exact: true }).fill("1000.00");
        await page.getByRole("button", { name: "Create forwarding rule", exact: true }).click();
        await expect(
          page.getByRole("region", { name: "Forwarding rules", exact: true }),
        ).toContainText("Invoice total greater than EUR 1000.00");
        expect(await captures()).toHaveLength(0);
      },
    );
    await step(
      "a lost preview receipt freezes its inputs and recovers verified source quotes without sending",
      async () => {
        await page
          .getByRole("button", { name: `Preview invoice rule ${name}`, exact: true })
          .click();
        await expect(
          preview()
            .getByLabel("Preview message", { exact: true })
            .locator(`option[value="${sourceId}"]`),
        ).toHaveCount(1);
        await preview().getByLabel("Preview message", { exact: true }).selectOption(sourceId);
        let posts = 0;
        await page.route("**/api/mail-forwarding/rules/*/preview", async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          posts++;
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "unavailable", message: "Synthetic lost preview receipt." },
            }),
          });
        });
        await preview().getByRole("button", { name: "Run invoice preview", exact: true }).click();
        await expect(preview()).toContainText("The preview request was not confirmed.");
        await expect(preview().getByLabel("Preview message", { exact: true })).toBeDisabled();
        await expect(
          preview().getByRole("button", { name: "Retry unchanged preview", exact: true }),
        ).toBeDisabled();
        await preview().getByRole("button", { name: "Check preview result", exact: true }).click();
        await expect(preview()).toContainText("Matches — human review required");
        await expect(preview()).toContainText("Extracted total: EUR 1250.00");
        await expect(preview().getByRole("blockquote")).toContainText("Total due: EUR 1250.00");
        expect(posts).toBe(1);
        expect(await captures()).toHaveLength(0);
        await page.unroute("**/api/mail-forwarding/rules/*/preview");
      },
    );
    await step(
      "a missing total stays unresolved in both the live journal and the private preview",
      async () => {
        await preview().getByRole("button", { name: "Close preview", exact: true }).click();
        const source = await fixture("missing");
        missingId = source.mailId;
        expect(source.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText(
          "Invoice evidence is unavailable, so this copy was not forwarded.",
        );
        await expect(
          page.getByRole("button", { name: `Release copy ${source.deliveryIds[0]}`, exact: true }),
        ).toHaveCount(0);
        await page
          .getByRole("button", { name: `Preview invoice rule ${name}`, exact: true })
          .click();
        await preview().getByLabel("Preview message", { exact: true }).selectOption(missingId);
        await preview().getByRole("button", { name: "Run invoice preview", exact: true }).click();
        await expect(preview()).toContainText("No reliable comparison");
        await expect(preview()).toContainText(
          "The message did not provide every required invoice value.",
        );
        expect(await captures()).toHaveLength(0);
      },
    );
    await step(
      "a matching new arrival is held until the owner releases its reviewed copy",
      async () => {
        await preview().getByRole("button", { name: "Close preview", exact: true }).click();
        const incoming = await fixture("match");
        expect(incoming.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText(
          "Invoice condition matched. Review the source and destination before releasing this copy.",
        );
        await page
          .getByRole("button", { name: `Release copy ${incoming.deliveryIds[0]}`, exact: true })
          .click();
        await expect(page.getByRole("status").filter({ hasText: "Copy released." })).toBeVisible();
        await expect(
          page.getByRole("button", {
            name: `Release copy ${incoming.deliveryIds[0]}`,
            exact: true,
          }),
        ).toHaveCount(0);
        expect(await captures()).toHaveLength(0);
      },
    );
    await step(
      "ready evidence is reusable and a budget-held preview offers an exact protected resume",
      async () => {
        // Three fixture inferences have used this workspace's burst. Reuse the
        // first ready message to prove preview checks remain free of action effects.
        await page
          .getByRole("button", { name: `Preview invoice rule ${name}`, exact: true })
          .click();
        await preview().getByLabel("Preview message", { exact: true }).selectOption(sourceId);
        await preview().getByRole("button", { name: "Run invoice preview", exact: true }).click();
        await expect(preview()).toContainText("Matches — human review required");
        expect(await captures()).toHaveLength(0);
        await preview().getByRole("button", { name: "Close preview", exact: true }).click();
        // The held message above was explicitly released; its provider drain is
        // covered by migrated-D1 tests. Budget exhaustion must not be bypassed by
        // a browser fixture or a new message.
        const waiting = await fixture("match", "accepted");
        expect(waiting.deliveryIds).toHaveLength(1);
        await refresh();
        await expect(journal()).toContainText("Waiting for analysis");
        expect(await captures()).toHaveLength(0);
        await page
          .getByRole("button", { name: `Preview invoice rule ${name}`, exact: true })
          .click();
        await preview().getByLabel("Preview message", { exact: true }).selectOption(waiting.mailId);
        await preview().getByRole("button", { name: "Run invoice preview", exact: true }).click();
        await expect(preview()).toContainText("Preview pending");
        await expect(
          preview().getByRole("button", { name: "Resume preview", exact: true }),
        ).toBeEnabled();
        await preview().getByRole("button", { name: "Check preview result", exact: true }).click();
        await expect(preview()).toContainText("Preview pending");
        await preview().getByRole("button", { name: "Resume preview", exact: true }).click();
        await expect(preview()).toContainText("Preview pending");
        await expect(preview()).toContainText(
          "The workspace extraction budget is temporarily used up. Check later.",
        );
        expect(await captures()).toHaveLength(0);
        await page.emulateMedia({ colorScheme: "dark" });
        expect(
          await page.locator("body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
      },
    );
    note(
      "Fixed server-authored synthetic invoice responses only; no real Clairic quality or hosted delivery claim. Historical previews enqueue no copies; the real budget is preserved. Migrated-D1 captured transport tests cover deduplication, reviewed acceptance and final evidence/source/rule races.",
    );
  },
});
