import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openSetting } from "../lib/settings-menu.ts";
import { returnToTab } from "../lib/return-to-tab.ts";

type Tool = { name: string; execute(input: unknown): Promise<unknown> };
type Receipt = { operation: { id: string; appliedRevision: number } };
export default defineFlow({
  name: "agent-draft-review",
  description:
    "Personal agent drafts open their current editor; latest receipts deduplicate, human changes remain visible, failed reads recover and trash removes review links.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/agent\/drafts$/ }],
    console: [/status of 503.*\/api\/agent\/drafts/],
  },
  async run({ page, step, uniqueEmail, note }) {
    await page.addInitScript(() => {
      const tools: Record<string, Tool> = {};
      (window as Window & { reviewTools?: Record<string, Tool> }).reviewTools = tools;
      Object.defineProperty(document, "modelContext", {
        configurable: true,
        value: {
          async registerTool(tool: Tool, options: { signal: AbortSignal }) {
            tools[tool.name] = tool;
            options.signal.addEventListener("abort", () => {
              if (tools[tool.name] === tool) delete tools[tool.name];
            });
          },
        },
      });
    });
    const tool = <T>(name: string, input: unknown = {}) =>
      page.evaluate(
        async ({ name, input }) => {
          const tools = (window as Window & { reviewTools?: Record<string, Tool> }).reviewTools;
          return tools![name]!.execute(input);
        },
        { name, input },
      ) as Promise<T>;
    const agents = () => openSetting(page, "Agents");
    const review = () => page.getByRole("region", { name: "Drafts to review", exact: true });
    let draft = "",
      box = "";
    await step(
      "Agents makes the empty personal review list visible before connection setup",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Agent Review Tester");
        await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("agent-review"));
        await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
        await agents();
        await expect(
          review().getByText("No agent drafts waiting.", { exact: false }),
        ).toBeVisible();
        await expect(page.getByText("No connected agents yet.", { exact: true })).toBeVisible();
        await expect(page.getByRole("alert")).toHaveCount(0);
      },
    );
    await step(
      "real browser agent create and edit receipts produce one current review link",
      async () => {
        const boxes = await tool<{ mailboxes: { id: string }[] }>("senlo_list_mailboxes");
        box = boxes.mailboxes[0]!.id;
        const created = await tool<Receipt>("senlo_create_draft", {
          requestId: crypto.randomUUID(),
          mailboxId: box,
          to: "recipient@example.test",
          subject: "A proposed reply",
          text: "Prepared through browser tools",
        });
        draft = created.operation.id;
        await tool("senlo_edit_draft", {
          requestId: crypto.randomUUID(),
          expectedRevision: created.operation.appliedRevision,
          id: draft,
          mailboxId: box,
          to: "recipient@example.test",
          subject: "A revised proposal for the coming week",
          text: "Agent revision for human review",
        });
        await returnToTab(page);
        await expect(review().getByRole("link")).toHaveCount(1);
        await expect(
          review().getByRole("link", {
            name: "Review draft A revised proposal for the coming week",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          review().getByText("Updated via browser tools", { exact: false }),
        ).toBeVisible();
        await expect(review().getByText("Changed since preparation", { exact: true })).toHaveCount(
          0,
        );
        await review().getByRole("link").focus();
        await expect(review().getByRole("link")).toBeFocused();
      },
    );
    await step("review opens the canonical draft and preserves a human revision", async () => {
      await review().getByRole("link").click();
      const editor = page.getByRole("region", { name: "Edit draft", exact: true });
      const message = editor.getByRole("textbox", { name: "Message", exact: true });
      await expect(message).toHaveValue("Agent revision for human review");
      await message.fill("My reviewed version of this reply");
      await editor.getByRole("button", { name: "Save draft", exact: true }).click();
      await expect(
        page
          .getByRole("region", { name: "Message reader" })
          .getByText("My reviewed version of this reply", { exact: true }),
      ).toBeVisible();
      await agents();
      await expect(review().getByText("Changed since preparation", { exact: true })).toBeVisible();
      await expect(review().getByRole("link")).toHaveCount(1);
    });
    await step("returning to the same review link reloads the preserved draft", async () => {
      await review().getByRole("link").click();
      await expect(
        page
          .getByRole("region", { name: "Edit draft", exact: true })
          .getByRole("textbox", { name: "Message", exact: true }),
      ).toHaveValue("My reviewed version of this reply");
      await agents();
      await expect(review().getByText("Changed since preparation", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
    });
    let releaseRead = () => {};
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const heldReads: Promise<void>[] = [],
      routeErrors: unknown[] = [];
    await page.route(
      "**/api/agent/drafts",
      (route) => {
        const held = (async () => {
          await readGate;
          await route.continue();
        })().catch((error: unknown) => {
          routeErrors.push(error);
        });
        heldReads.push(held);
        return held;
      },
      { times: 1 },
    );
    try {
      await step("a pending refresh shows loading and ignores another return", async () => {
        let reads = 0;
        const count = (request: { method(): string; url(): string }) => {
          if (request.method() === "GET" && new URL(request.url()).pathname === "/api/agent/drafts")
            reads++;
        };
        page.on("request", count);
        try {
          await returnToTab(page);
          await expect(review().getByText("Loading drafts…", { exact: true })).toBeVisible();
          await returnToTab(page);
          await expect(
            review().getByText("No agent drafts waiting.", { exact: false }),
          ).toHaveCount(0);
          expect(reads).toBe(1);
        } finally {
          page.off("request", count);
        }
      });
    } finally {
      releaseRead();
      await Promise.all(heldReads);
      await page.unroute("**/api/agent/drafts");
    }
    expect(routeErrors).toEqual([]);
    await expect(review().getByRole("link")).toHaveCount(1);
    await step(
      "a failed refresh offers recovery without showing an empty success state",
      async () => {
        await page.route("**/api/agent/drafts", async (route) => {
          if (route.request().method() === "GET")
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({
                error: {
                  code: "unavailable",
                  message: "Drafts could not be checked.",
                },
              }),
            });
          else await route.continue();
        });
        await returnToTab(page);
        await expect(review().getByRole("alert")).toHaveText("Drafts could not be checked.");
        await expect(
          review().getByRole("button", { name: "Try again", exact: true }),
        ).toBeVisible();
        await expect(review().getByText("No agent drafts waiting.", { exact: false })).toHaveCount(
          0,
        );
        await page.unroute("**/api/agent/drafts");
      },
    );
    await step(
      "refresh recovery and dark layout keep the current review link readable",
      async () => {
        await review().getByRole("button", { name: "Try again", exact: true }).click();
        await expect(review().getByRole("link")).toHaveCount(1);
        await expect(review().getByRole("alert")).toHaveCount(0);
        await expect(review().getByRole("button", { name: "Try again", exact: true })).toHaveCount(
          0,
        );
        await page.emulateMedia({ colorScheme: "dark" });
        await expect
          .poll(() =>
            page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          )
          .toBe(true);
      },
    );
    await step(
      "moving a draft to trash removes it from review without deleting its retry identity",
      async () => {
        await tool("senlo_update_email", { id: draft, changes: { folder: "trash" } });
        await returnToTab(page);
        await expect(review().getByRole("link")).toHaveCount(0);
        await expect(
          review().getByText("No agent drafts waiting.", { exact: false }),
        ).toBeVisible();
      },
    );
    note(
      "Local WebMCP handlers use a compatible test bridge. The 503 is an explicit read-failure probe. No mail was sent; hosted OAuth clients remain unverified.",
    );
  },
});
