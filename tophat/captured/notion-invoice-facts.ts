import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import * as captured from "../../src/core/contracts/notion-captured.ts";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import {
  getMailInvoiceFacts,
  type MailInvoiceFacts,
} from "../../src/core/contracts/mail-invoice-facts.ts";

const suggestedTitle = "Review invoice for EUR 1250.00",
  invoiceNotes = "Invoice total: EUR 1250.00\nAmount quote: 1250.00\nCurrency quote: EUR";

export default defineFlow({
  name: "notion-invoice-facts",
  description:
    "Reuse captured source-bound invoice facts, apply individual suggestions explicitly without losing human edits, keep uncertain facts unresolved and recover one reviewed Notion task after lost acceptance.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("notion-invoice-owner"),
      taskPosts: string[] = [],
      factPosts: string[] = [];
    const panel = () => page.getByRole("region", { name: "Notion task", exact: true }),
      facts = () => panel().getByRole("region", { name: "Invoice facts", exact: true }),
      title = () => panel().getByLabel("Task title", { exact: true }),
      notes = () => panel().getByLabel("Notes to share", { exact: true });
    let readyId = "",
      missingId = "",
      lowId = "",
      waitingId = "",
      openedId = "",
      shared: MailInvoiceFacts;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() !== "POST") return;
      if (/^\/api\/mail\/[^/]+\/notion-task$/.test(path)) taskPosts.push(path);
      if (/^\/api\/mail\/[^/]+\/invoice-facts$/.test(path)) factPosts.push(path);
    });
    const audit = async () => {
      const response = await page.request.get(captured.getCapturedNotionAudit.path);
      expect(response.status()).toBe(200);
      return captured.getCapturedNotionAudit.response.parse(await response.json());
    };
    const readFacts = async (id: string) => {
      const response = await page.request.get(`/api/mail/${encodeURIComponent(id)}/invoice-facts`);
      expect(response.status()).toBe(200);
      return getMailInvoiceFacts.response.parse(await response.json()).facts;
    };
    async function open(id: string) {
      openedId = id;
      await page.goto(`/app?mail=${encodeURIComponent(id)}`);
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Notion task", exact: true }).click();
      await expect(panel()).toBeVisible();
      await expect(
        panel().getByRole("button", { name: "Refresh task status", exact: true }),
      ).toBeEnabled();
    }
    async function loadFacts() {
      const response = page.waitForResponse(
        (value) =>
          value.request().method() === "GET" &&
          new URL(value.url()).pathname === `/api/mail/${openedId}/invoice-facts`,
      );
      await facts().getByRole("button", { name: "Load invoice facts", exact: true }).click();
      expect((await response).status()).toBe(200);
      await expect(
        facts().getByRole("button", { name: "Check invoice facts", exact: true }),
      ).toBeEnabled();
    }
    async function checkFacts() {
      const response = page.waitForResponse(
        (value) =>
          value.request().method() === "GET" &&
          new URL(value.url()).pathname === `/api/mail/${openedId}/invoice-facts`,
      );
      await facts().getByRole("button", { name: "Check invoice facts", exact: true }).click();
      expect((await response).status()).toBe(200);
      await expect(
        facts().getByRole("button", { name: "Check invoice facts", exact: true }),
      ).toBeEnabled();
    }
    async function noActions() {
      expect(taskPosts).toHaveLength(0);
      expect((await audit()).pages).toHaveLength(0);
    }
    async function cannotApply() {
      for (const name of ["Use suggested title", "Append invoice notes"]) {
        const button = facts().getByRole("button", { name, exact: true });
        if (await button.count()) await expect(button).toBeDisabled();
      }
    }

    await step("a verified owner opens the explicit captured Notion account", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Invoice task rehearsal");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("notion-invoice-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible();
      await page.goto((await mailbox(email, "verify-email")).link);
      expect(
        (await page.request.post(captured.seedCapturedNotion.path, { data: {} })).status(),
      ).toBe(200);
      await page.goto("/app/notion");
      await expect(page.getByText("Captured ReSynapse workspace", { exact: true })).toBeVisible();
      await noActions();
    });
    await step(
      "the owner saves a destination and fixed invoice analysis creates no forwarding copies or tasks",
      async () => {
        await page.getByLabel("Search shared Notion databases", { exact: true }).fill("tasks");
        await page.getByRole("button", { name: "Find databases", exact: true }).click();
        await page.getByRole("button", { name: "Use ReSynapse tasks", exact: true }).click();
        await page.getByLabel("Project", { exact: true }).selectOption("project");
        await page.getByLabel("Assignees", { exact: true }).selectOption("people");
        await page.getByLabel("Due date", { exact: true }).selectOption("due");
        await page.getByRole("button", { name: "Review destination", exact: true }).click();
        await page
          .getByRole("region", { name: "Review Notion destination", exact: true })
          .getByRole("button", { name: "Save task destination", exact: true })
          .click();
        await expect(
          page.getByRole("button", { name: "Pause task creation", exact: true }),
        ).toBeVisible();
        const boxes = await page.request.get("/api/mailboxes");
        expect(boxes.status()).toBe(200);
        const mailboxId = (await boxes.json()).mailboxes[0].id;
        const sourceIds: string[] = [];
        for (const invoice of ["match", "missing", "low", "match"] as const) {
          const response = await page.request.post(createForwardingPreview.path, {
            data: { mailboxId, invoice, mode: "held" },
          });
          expect(response.status()).toBe(200);
          const fixture = createForwardingPreview.response.parse(await response.json());
          expect(fixture.deliveryIds).toEqual([]);
          sourceIds.push(fixture.mailId);
        }
        [readyId, missingId, lowId, waitingId] = sourceIds as [string, string, string, string];
        shared = await readFacts(readyId);
        expect(shared.state).toBe("ready");
        expect(shared.extractionId).toBeTruthy();
        expect((await readFacts(missingId)).reason).toBe("missing_value");
        expect((await readFacts(lowId)).reason).toBe("low_confidence");
        expect((await readFacts(waitingId)).reason).toBe("budget_wait");
        expect(factPosts).toHaveLength(0);
        await noActions();
      },
    );
    await step(
      "loading and checking existing facts show exact quotes without editing any task field",
      async () => {
        await open(readyId);
        await title().fill("Human title before analysis");
        await notes().fill("Human notes before analysis");
        await panel().getByRole("button", { name: "Load projects", exact: true }).click();
        await panel().getByLabel("Project", { exact: true }).selectOption({ label: "Client work" });
        await panel().getByRole("button", { name: "Load people", exact: true }).click();
        await panel().getByLabel("Alex Preview", { exact: true }).check();
        await panel().getByLabel("Due date", { exact: true }).fill("2026-11-12");
        await loadFacts();
        await expect(facts()).toContainText("Invoice facts ready");
        await expect(facts()).toContainText("Invoice total: EUR 1250.00");
        await expect(facts()).toContainText("Amount quote: 1250.00");
        await expect(facts()).toContainText("Currency quote: EUR");
        await expect(facts().getByRole("blockquote")).toContainText("Total due: EUR 1250.00");
        await checkFacts();
        await expect(title()).toHaveValue("Human title before analysis");
        await expect(notes()).toHaveValue("Human notes before analysis");
        await expect(panel().getByLabel("Due date", { exact: true })).toHaveValue("2026-11-12");
        await expect(panel().getByLabel("Alex Preview", { exact: true })).toBeChecked();
        const checked = await readFacts(readyId);
        expect([checked.extractionId, checked.revision]).toEqual([
          shared.extractionId,
          shared.revision,
        ]);
        expect(factPosts).toHaveLength(0);
        await noActions();
      },
    );
    await step(
      "explicit suggestions change only their chosen field and preserve current human notes and choices",
      async () => {
        await notes().fill("Human notes edited after loading");
        await facts().getByRole("button", { name: "Use suggested title", exact: true }).click();
        await expect(title()).toHaveValue(suggestedTitle);
        await expect(notes()).toHaveValue("Human notes edited after loading");
        await facts().getByRole("button", { name: "Append invoice notes", exact: true }).click();
        await expect(notes()).toHaveValue(`Human notes edited after loading\n\n${invoiceNotes}`);
        await expect(title()).toHaveValue(suggestedTitle);
        await expect(
          panel().getByLabel("Project", { exact: true }).locator("option:checked"),
        ).toHaveText("Client work");
        await expect(panel().getByLabel("Alex Preview", { exact: true })).toBeChecked();
        await expect(panel().getByLabel("Due date", { exact: true })).toHaveValue("2026-11-12");
        const fullNotes = "N".repeat(1990);
        await notes().fill(fullNotes);
        await facts().getByRole("button", { name: "Append invoice notes", exact: true }).click();
        await expect(facts()).toContainText("The invoice notes would exceed 2,000 characters.");
        await expect(notes()).toHaveValue(fullNotes);
        await notes().fill(`Human notes edited after loading\n\n${invoiceNotes}`);
        expect(factPosts).toHaveLength(0);
        await noActions();
      },
    );
    await step(
      "an edit made during apply-time checking survives the actual late facts response",
      async () => {
        await title().fill("Human title before guarded apply");
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const match = `**/api/mail/${readyId}/invoice-facts*`;
        let intercepted = false;
        await page.route(match, async (route) => {
          if (route.request().method() !== "GET" || intercepted) {
            await route.continue();
            return;
          }
          intercepted = true;
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await held;
          await route.fulfill({ response });
        });
        try {
          const request = page.waitForRequest(
            (value) =>
              value.method() === "GET" &&
              new URL(value.url()).pathname === `/api/mail/${readyId}/invoice-facts`,
          );
          await facts().getByRole("button", { name: "Use suggested title", exact: true }).click();
          await request;
          await expect(title()).toBeEnabled();
          await title().fill("Newest human title during checking");
          release();
          await expect(
            facts().getByRole("button", { name: "Check invoice facts", exact: true }),
          ).toBeEnabled();
          await expect(facts()).toContainText("Task fields changed while checking the facts.");
          await expect(title()).toHaveValue("Newest human title during checking");
          expect(intercepted).toBe(true);
        } finally {
          release();
          await page.unroute(match);
        }
        await checkFacts();
        await expect(title()).toHaveValue("Newest human title during checking");
        await noActions();
      },
    );
    await step(
      "missing, uncertain and budget-waiting facts never become form suggestions or automatic tasks",
      async () => {
        for (const id of [missingId, lowId]) {
          await open(id);
          await title().fill("Manual unresolved title");
          await notes().fill("Manual unresolved notes");
          await loadFacts();
          await expect(facts()).toContainText("No reliable invoice facts");
          await cannotApply();
          await expect(title()).toHaveValue("Manual unresolved title");
          await expect(notes()).toHaveValue("Manual unresolved notes");
        }
        await open(waitingId);
        await loadFacts();
        await expect(facts()).toContainText("Invoice analysis pending");
        await checkFacts();
        const beforeResume = factPosts.length;
        const resumed = page.waitForResponse(
          (value) =>
            value.request().method() === "POST" &&
            new URL(value.url()).pathname === `/api/mail/${waitingId}/invoice-facts`,
        );
        await facts().getByRole("button", { name: "Resume invoice analysis", exact: true }).click();
        expect((await resumed).status()).toBe(200);
        await expect(
          facts().getByRole("button", { name: "Check invoice facts", exact: true }),
        ).toBeEnabled();
        await expect(facts()).toContainText("Invoice analysis pending");
        expect(factPosts).toHaveLength(beforeResume + 1);
        expect((await readFacts(waitingId)).reason).toBe("budget_wait");
        await cannotApply();
        await noActions();
      },
    );
    await step(
      "human review precedes the sole captured Notion write even when its acceptance receipt is lost",
      async () => {
        await open(readyId);
        await loadFacts();
        await expect(facts()).toContainText("Invoice facts ready");
        await title().fill("Reviewed invoice approval");
        await notes().fill("Selected human notes only");
        await facts().getByRole("button", { name: "Append invoice notes", exact: true }).click();
        await expect(notes()).toHaveValue(`Selected human notes only\n\n${invoiceNotes}`);
        await panel().getByRole("button", { name: "Review task", exact: true }).click();
        const review = panel().getByRole("region", { name: "Review Notion task", exact: true });
        await expect(review).toContainText("Reviewed invoice approval");
        await expect(review).toContainText("Amount quote: 1250.00");
        await noActions();
        expect(
          (
            await page.request.post(captured.setCapturedNotionOutcome.path, {
              data: { next: "accept_unknown" },
            })
          ).status(),
        ).toBe(200);
        await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
        await expect(
          panel().getByRole("button", { name: "Check Notion for task", exact: true }),
        ).toBeVisible();
        const saved = await audit();
        expect(saved.pages).toHaveLength(1);
        expect(saved.pages[0]!.snapshot).toMatchObject({
          title: "Reviewed invoice approval",
          notes: `Selected human notes only\n\n${invoiceNotes}`,
        });
        expect(new URL(saved.pages[0]!.snapshot.sourceUrl).searchParams.get("mail")).toBe(readyId);
        expect(saved.pages[0]!.snapshot.notes).not.toContain("Synthetic invoice rehearsal.");
        expect(taskPosts).toHaveLength(1);
      },
    );
    await step(
      "reload and explicit reconciliation adopt the existing task without another analysis or page write",
      async () => {
        const analysisPosts = factPosts.length;
        await open(readyId);
        await expect(
          panel().getByRole("button", { name: "Review another attempt", exact: true }),
        ).toHaveCount(0);
        await panel().getByRole("button", { name: "Check Notion for task", exact: true }).click();
        await expect(
          panel().getByRole("heading", { name: "Task created", exact: true }),
        ).toBeVisible();
        expect((await audit()).pages).toHaveLength(1);
        expect(taskPosts).toHaveLength(1);
        expect(factPosts).toHaveLength(analysisPosts);
        await page.emulateMedia({ colorScheme: "dark" });
        expect(
          await panel().evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
      },
    );
    note(
      "Local captured inference and Notion only. Fixed match/missing/low source fixtures use real owned admission, the unchanged three-attempt workspace burst and immutable evidence; no forwarding rules, external AI, real Notion or native-device acceptance. Suggestions require explicit field actions and the existing human task review; lost acceptance is reconciled without resending.",
    );
  },
});
