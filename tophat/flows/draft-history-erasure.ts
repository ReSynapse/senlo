import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "draft-history-erasure",
  description:
    "Delete an actual draft with 51 create/edit receipts; keep its reader visible during bounded history cleanup and report completion only after the final guarded deletion.",
  async run({ page, baseUrl, step, uniqueEmail, note }) {
    if (!["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname))
      throw new Error("Synthetic history clients require local development.");
    let id = "",
      release!: () => void,
      continued!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const entered = new Promise<void>((done) => {
      continued = done;
    });
    const results: { deleted: boolean; more: boolean }[] = [];
    let sends = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/send")) sends++;
    });
    await step("a local owner opens the mailbox", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("History Erasure Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("history-erasure"));
      await page.getByLabel("Password", { exact: true }).fill("history-erasure-preview-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
    });
    await step("a draft with 51 real agent receipts is ready in Trash", async () => {
      const boxes = (await (await page.request.get(`${baseUrl}/api/mailboxes`)).json()) as {
        mailboxes: { id: string }[];
      };
      const input = {
        mailboxId: boxes.mailboxes[0]!.id,
        to: "recipient@example.test",
        subject: "Private history cleanup",
        text: "Private version 0",
      };
      const group = Math.floor(Math.random() * 256);
      let revision = 0;
      // Three independent reserved local clients accumulate real history under the unchanged 20/minute limiter.
      for (let i = 0; i < 51; i++) {
        const headers = {
          "cf-connecting-ip": `198.18.${group}.${Math.floor(i / 18) + 1}`,
        };
        const response = await page.request.fetch(
          `${baseUrl}/api/agent/drafts${i ? `/${id}` : ""}`,
          {
            method: i ? "PUT" : "POST",
            headers,
            data: {
              ...input,
              text: `Private version ${i}`,
              requestId: crypto.randomUUID(),
              ...(i ? { expectedRevision: revision } : {}),
            },
          },
        );
        expect(response.status(), await response.text()).toBe(200);
        const saved = (await response.json()) as {
          operation: { id: string; appliedRevision: number };
        };
        id = saved.operation.id;
        revision = saved.operation.appliedRevision;
      }
      expect(
        (
          await page.request.patch(`${baseUrl}/api/mail/${id}`, {
            data: { folder: "trash" },
          })
        ).status(),
      ).toBe(200);
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name: "Trash", exact: true }).click();
      await page
        .getByRole("button", {
          name: "Read Private history cleanup",
          exact: true,
        })
        .click();
      await expect(
        page
          .getByRole("region", { name: "Message reader", exact: true })
          .getByText("Private version 50", { exact: true }),
      ).toBeVisible();
    });
    await page.route(`**/api/mail/${id}`, async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      if (results.length === 1) {
        continued();
        await held;
      }
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      results.push(await response.json());
      await route.fulfill({ response });
    });
    try {
      await step(
        "cleanup progress keeps the private reader visible and does not claim deletion",
        async () => {
          await page.getByRole("button", { name: "Delete forever", exact: true }).click();
          await page
            .getByRole("dialog", { name: "Delete this message forever?" })
            .getByRole("button", { name: "Delete forever", exact: true })
            .click();
          await entered;
          expect(results).toEqual([{ deleted: false, more: true }]);
          await expect(
            page.getByRole("dialog", { name: "Delete this message forever?" }).getByRole("status"),
          ).toBeVisible();
          await expect(
            page
              .getByRole("region", { name: "Message reader", exact: true })
              .getByText("Private version 50", { exact: true }),
          ).toBeVisible();
          await expect(page.getByText("Message deleted forever.", { exact: true })).toHaveCount(0);
        },
      );
      await step("dark mode keeps cleanup progress readable in the confirmation", async () => {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(
          page.getByRole("dialog", { name: "Delete this message forever?" }).getByRole("status"),
        ).toHaveText("Removing draft history…");
        // The busy confirm button names its action (ConfirmationDialog busyLabel).
        await expect(
          page
            .getByRole("dialog", { name: "Delete this message forever?" })
            .getByRole("button", { name: "Deleting…", exact: true }),
        ).toBeDisabled();
      });
      await step("the final guarded deletion clears the reader without sending mail", async () => {
        release();
        await expect(
          page.getByRole("status").filter({ hasText: "Message deleted forever." }),
        ).toBeVisible();
        expect(results).toEqual([
          { deleted: false, more: true },
          { deleted: true, more: false },
        ]);
        await expect(
          page
            .getByRole("region", { name: "Message reader", exact: true })
            .getByText("Private version 50", { exact: true }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", {
            name: "Read Private history cleanup",
            exact: true,
          }),
        ).toHaveCount(0);
        expect(sends).toBe(0);
      });
    } finally {
      release();
      await page.unroute(`**/api/mail/${id}`);
    }
    note(
      "Actual local Worker/D1 history and both DELETE responses. Only the second response is held for inspection; no reply is fabricated. Three reserved local clients retain the real limiter. This proves the browser journey, not hosted or native deletion.",
    );
  },
});
