import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { returnToTab } from "../lib/return-to-tab.ts";
export default defineFlow({
  name: "mail-details",
  description:
    "A verified owner saves project/date conditions, dry-runs shared source quotes, retains a held live copy, and explicitly applies existing facts to an event without publication. Fixed local fixtures only.",
  async run({ page, step, uniqueEmail, mailbox, baseUrl, note }) {
    const owner = uniqueEmail("details-owner"),
      destination = uniqueEmail("details-target"),
      ruleName = "Project deadlines";
    let mailboxId = "",
      mailId = "";
    const fixture = async () => {
      const response = await page.request.post("/api/dev/forwarding", {
        data: { mailboxId, details: "match", mode: "held" },
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as { mailId: string; deliveryIds: string[] };
    };
    await step("a verified owner confirms the destination using captured local mail", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Mail facts rehearsal");
      await page.getByLabel("Email", { exact: true }).fill(owner);
      await page.getByLabel("Password", { exact: true }).fill("mail-facts-rehearsal-123");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      await page.goto((await mailbox(owner, "verify-email")).link);
      await page.goto("/app/automations/forwarding");
      await page.getByLabel("Destination email", { exact: true }).fill(destination);
      await page
        .getByRole("button", { name: "Request destination confirmation", exact: true })
        .click();
      const recipient = await page.context().browser()!.newContext({ baseURL: baseUrl });
      try {
        const confirm = await recipient.newPage();
        await confirm.goto((await mailbox(destination, "forward-destination-verification")).link);
        await confirm
          .getByRole("button", { name: "Confirm forwarding destination", exact: true })
          .click();
        await expect(confirm.getByRole("status")).toContainText("Destination confirmed.");
      } finally {
        await recipient.close();
      }
      await returnToTab(page);
      await expect(
        page.getByRole("region", { name: "Forwarding destinations", exact: true }),
      ).toContainText("Confirmed and ready");
      mailboxId = await page.getByLabel("Source inbox", { exact: true }).inputValue();
      const source = await fixture();
      mailId = source.mailId;
      expect(source.deliveryIds).toEqual([]);
    });
    await step("project and due date conditions save as one rule", async () => {
      await page.getByLabel("Rule name", { exact: true }).fill(ruleName);
      await page
        .getByLabel("Subject contains", { exact: true })
        .fill("Synthetic project rehearsal");
      await page
        .getByRole("checkbox", { name: "Require a project reference", exact: true })
        .check();
      await page
        .getByRole("combobox", { name: "Project comparison", exact: true })
        .selectOption("eq");
      await page.getByLabel("Project reference", { exact: true }).fill("RES-42");
      await page.getByRole("checkbox", { name: "Require a due date", exact: true }).check();
      await page
        .getByRole("combobox", { name: "Due date comparison", exact: true })
        .selectOption("before");
      await page.getByLabel("Due date", { exact: true }).fill("2026-11-04");
      await page.getByRole("button", { name: "Create forwarding rule", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "Forwarding rules", exact: true }),
      ).toContainText(ruleName);
    });
    await step("a historical dry run shows source quotes without creating a delivery", async () => {
      const preview = page.getByRole("region", {
        name: `Test fact conditions ${ruleName}`,
        exact: true,
      });
      await preview
        .getByRole("combobox", { name: "Test source message", exact: true })
        .selectOption(mailId);
      await preview.getByText("Mail facts", { exact: true }).click();
      await preview.getByRole("button", { name: "Load mail facts", exact: true }).click();
      await expect(preview).toContainText(
        "Fact conditions match. Live copies still require review.",
      );
      await expect(preview).toContainText("2026-11-02");
      await expect(preview).toContainText("RES-42");
      const response = await page.request.get("/api/mail-forwarding/deliveries");
      expect(response.status()).toBe(200);
      expect(((await response.json()) as { deliveries: unknown[] }).deliveries).toHaveLength(0);
    });
    await step("a live matching arrival remains held for explicit review", async () => {
      expect((await fixture()).deliveryIds).toHaveLength(1);
      await returnToTab(page);
      const journal = page.getByRole("region", {
        name: "Forwarding delivery journal",
        exact: true,
      });
      await expect(journal).toContainText("Review");
      const response = await page.request.get(
        `/api/dev/mailbox?to=${encodeURIComponent(destination)}`,
      );
      expect(response.status()).toBe(200);
      expect(
        ((await response.json()) as { messages: { template: string }[] }).messages.filter(
          (message) => message.template === "auto-forward",
        ),
      ).toHaveLength(0);
    });
    await step(
      "existing mail facts explicitly prefill event fields before human save",
      async () => {
        await page.goto(`/app?mail=${mailId}`);
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await page.getByRole("button", { name: "Create event", exact: true }).click();
        const event = page.getByRole("region", { name: "Create event", exact: true });
        await expect(event.getByLabel("Event title", { exact: true })).toHaveValue(
          "Synthetic project rehearsal",
        );
        await event.getByText("Mail facts", { exact: true }).click();
        await event.getByRole("button", { name: "Load mail facts", exact: true }).click();
        await expect(event.getByRole("button", { name: "Use title", exact: true })).toBeVisible();
        await expect(event.getByLabel("Event title", { exact: true })).toHaveValue(
          "Synthetic project rehearsal",
        );
        await event.getByRole("button", { name: "Use title", exact: true }).click();
        await expect(event.getByLabel("Event title", { exact: true })).toHaveValue(
          "Review contract",
        );
        await event.getByRole("button", { name: "Use meeting start", exact: true }).click();
        await event.getByRole("button", { name: "Use meeting end", exact: true }).click();
        await event.getByRole("button", { name: "Use time zone", exact: true }).click();
        await expect(event.getByRole("combobox", { name: "Time zone", exact: true })).toHaveValue(
          "Europe/Brussels",
        );
        await expect(event.getByLabel("Starts", { exact: true })).toHaveValue("2026-11-03T10:00");
        await expect(event.getByLabel("Ends", { exact: true })).toHaveValue("2026-11-03T11:00");
        await event.getByRole("button", { name: "Use location", exact: true }).click();
        await expect(event.getByLabel("Location", { exact: true })).toHaveValue("Brussels");
        await event.getByRole("button", { name: "Create event", exact: true }).click();
        await expect(event).toHaveCount(0);
        await expect(page.getByText("Review contract", { exact: true })).toBeVisible();
        const saved = await page.request.get(
          "/api/events?start=2026-11-03T00%3A00%3A00.000Z&end=2026-11-04T00%3A00%3A00.000Z",
        );
        expect(saved.status()).toBe(200);
        expect((await saved.json()).events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              title: "Review contract",
              start: "2026-11-03T09:00:00.000Z",
              end: "2026-11-03T10:00:00.000Z",
              timezone: "Europe/Brussels",
            }),
          ]),
        );
        // A save the form confirmed leaves nothing to recover.
        await expect(
          page.getByRole("region", { name: "Event save recovery", exact: true }),
        ).toHaveCount(0);
      },
    );
    await step(
      "invoice event assistance reuses existing amount evidence before an explicit field change",
      async () => {
        const response = await page.request.post("/api/dev/forwarding", {
          data: { mailboxId, invoice: "match", mode: "held" },
        });
        expect(response.status()).toBe(200);
        const invoice = (await response.json()) as { mailId: string; deliveryIds: string[] };
        expect(invoice.deliveryIds).toEqual([]);
        await page.goto(`/app?mail=${invoice.mailId}`);
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await page.getByRole("button", { name: "Create event", exact: true }).click();
        const event = page.getByRole("region", { name: "Create event", exact: true });
        await event.getByText("Invoice facts", { exact: true }).click();
        await event.getByRole("button", { name: "Load invoice facts", exact: true }).click();
        await expect(event.getByLabel("Event title", { exact: true })).toHaveValue(
          "Synthetic invoice rehearsal",
        );
        await event.getByRole("button", { name: "Use invoice title", exact: true }).click();
        await expect(event.getByLabel("Event title", { exact: true })).toHaveValue(
          "Review invoice EUR 1250.00",
        );
        await event.getByRole("button", { name: "Create event", exact: true }).click();
        await expect(event).toHaveCount(0);
      },
    );
    await step("mail fact controls fit dark mode and the current viewport", async () => {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto("/app/automations/forwarding");
      await expect(page.getByRole("heading", { name: "Forwarding", exact: true })).toBeVisible();
      expect(
        await page
          .locator("body")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
    });
    note(
      "Synthetic source and captured inference only. Fact matches retain manual forwarding release; no external mail, calendar provider or real Clairic call occurred.",
    );
  },
});
