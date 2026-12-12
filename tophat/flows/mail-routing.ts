import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-routing",
  description:
    "An admin saves catch-all delivery, reviews a concurrent change and disables the fallback. A reserved-domain fixture supplies local ownership; it does not establish Cloudflare DNS or delivery evidence.",
  expected: {
    responses: [{ status: 409, path: /^\/api\/domains\/[^/]+\/routing$/ }],
    console: [/status of 409.*\/api\/domains\/[^/]+\/routing/],
  },
  async run({ page, step, uniqueEmail, note }) {
    let name = "",
      mailboxId = "",
      domainId = "";
    const selector = () => page.getByLabel(`Catch-all inbox for ${name}`, { exact: true });
    const save = () =>
      page.getByRole("button", { name: `Save catch-all for ${name}`, exact: true });
    await step(
      "ReSynapse preview uses a reserved mailbox and explains admin-owned addresses",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Routing preview");
        await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("routing"));
        await page.getByLabel("Password", { exact: true }).fill("routing-preview-1234");
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
        ).toBeVisible();
        const fixture = await page.request.post("/api/dev/mail-routing", { data: {} });
        expect(fixture.status()).toBe(200);
        ({ name, mailboxId, domainId } = await fixture.json());
        await page.goto("/app?view=domains");
        await expect(
          page.getByRole("heading", { name: "Bring your domain", exact: true }),
        ).toBeVisible();
        await expect(selector()).toBeEnabled();
        await expect(selector().getByRole("option", { name: /example\.test/ })).toHaveCount(1);
        await expect(save()).toBeDisabled();
      },
    );
    await step("catch-all save confirms the selected inbox", async () => {
      await selector().selectOption(mailboxId);
      await save().click();
      await expect(page.getByRole("status").filter({ hasText: "Catch-all saved." })).toBeVisible();
      await expect(selector()).toHaveValue(mailboxId);
      await expect(save()).toBeDisabled();
    });
    await step("a concurrent update requires refresh before another change", async () => {
      const external = await page.request.put(`/api/domains/${domainId}/routing`, {
        data: { revision: 1, catchAllMailboxId: null },
      });
      expect(external.status()).toBe(200);
      await selector().selectOption("");
      await save().click();
      await expect(page.getByRole("alert")).toContainText("Routing changed.");
      await expect(page.getByRole("status").filter({ hasText: "Refresh routing" })).toBeVisible();
      await expect(save()).toBeDisabled();
    });
    await step("refreshing reviews the current routing before another change", async () => {
      await page.getByRole("button", { name: `Refresh routing for ${name}`, exact: true }).click();
      await expect(selector()).toHaveValue("");
      await expect(selector()).toBeEnabled();
      await expect(page.getByRole("alert")).toHaveCount(0);
    });
    await step("turning catch-all off confirms rejection of unknown addresses", async () => {
      await selector().selectOption(mailboxId);
      await save().click();
      await expect(save()).toBeDisabled();
      await selector().selectOption("");
      await save().click();
      await expect(page.getByRole("status").filter({ hasText: "Catch-all is off." })).toBeVisible();
      await page.emulateMedia({ colorScheme: "dark" });
      expect(
        await page.locator("body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    });
    note(
      "Real local D1 routing reads/writes and revision conflict. The fixture creates only a random *.routing.example.test domain owned by this local workspace; hosted environments refuse the fixture. No real DNS or email is changed.",
    );
  },
});
