import { expect } from "../lib/expect.ts";
import { defineFlow } from "../lib/flow.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";

export default defineFlow({
  name: "agent-links",
  description:
    "Agent search returns bounded previews and owned links; links open trashed mail, unsent drafts and events, survive sign-in, and reject missing access.",
  expected: {
    responses: [{ status: 404, path: /^\/api\/mail\/absent-agent-link$/ }],
    console: [/status of 404.*\/api\/mail\/absent-agent-link/],
  },
  async run({ page, step, uniqueEmail, note }) {
    await page.addInitScript(() => {
      type Tool = { name: string; execute(input: unknown): Promise<unknown> };
      const tools: Record<string, Tool> = {};
      (window as Window & { senloAgentTools?: Record<string, Tool> }).senloAgentTools = tools;
      Object.defineProperty(document, "modelContext", {
        configurable: true,
        value: {
          async registerTool(tool: Tool, options: { signal: AbortSignal }) {
            tools[tool.name] = tool;
            options.signal.addEventListener("abort", () => {
              delete tools[tool.name];
            });
          },
        },
      });
    });
    const email = uniqueEmail("agent-links"),
      password = "correct-horse-battery";
    let mailUrl = "",
      draftUrl = "",
      eventUrl = "",
      workspace = "",
      source = "";
    await step("agent search returns a preview and a link to the owned message", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Agent Link Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Read A little space to think", exact: true }),
      ).toBeVisible();
      await page.waitForFunction(() =>
        Boolean(
          (window as Window & { senloAgentTools?: Record<string, unknown> }).senloAgentTools
            ?.senlo_search_emails,
        ),
      );
      const data = await page.evaluate(async () => {
        const tools = (
          window as Window & {
            senloAgentTools?: Record<string, { execute(input: unknown): Promise<unknown> }>;
          }
        ).senloAgentTools!;
        return (await tools.senlo_search_emails!.execute({ query: "nina@example.test" })) as {
          messages: { id: string; url: string; preview: string; text?: string }[];
        };
      });
      expect(data.messages).toHaveLength(1);
      expect(data.messages[0]!.preview.length).toBeLessThanOrEqual(480);
      expect(data.messages[0]!).not.toHaveProperty("text");
      mailUrl = data.messages[0]!.url;
      source = data.messages[0]!.id;
      workspace = new URL(mailUrl).searchParams.get("workspace")!;
      await page.goto(mailUrl);
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
    });
    await step("an agent result link opens its conversation after it moves to Trash", async () => {
      await page.getByRole("button", { name: "Move message to trash", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toHaveCount(0);
      await page.goto(mailUrl);
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Move to inbox", exact: true })).toBeVisible();
    });
    await step("full-body search finds a match beyond a bounded preview", async () => {
      const result = await page.evaluate(async () => {
        const tools = (
          window as Window & {
            senloAgentTools?: Record<string, { execute(input: unknown): Promise<unknown> }>;
          }
        ).senloAgentTools!;
        const boxes = (await tools.senlo_list_mailboxes!.execute({})) as {
          mailboxes: { id: string }[];
        };
        const draft = (await tools.senlo_create_draft!.execute({
          requestId: crypto.randomUUID(),
          mailboxId: boxes.mailboxes[0]!.id,
          to: "review@example.test",
          subject: "Agent prepared review",
          text: "X".repeat(99000) + " NeedleAtTheEnd",
        })) as { operation: { id: string; url: string } };
        const search = (await tools.senlo_search_emails!.execute({
          query: "NeedleAtTheEnd",
          folder: "drafts",
        })) as {
          messages: {
            id: string;
            url: string;
            textBytes: number;
            preview: string;
            previewTruncated: boolean;
          }[];
        };
        const read = (await tools.senlo_read_email!.execute({ id: draft.operation.id })) as {
          message: { text: string };
        };
        return {
          draft: draft.operation,
          search,
          fullLength: read.message.text.length,
          fullHasMatch: read.message.text.includes("NeedleAtTheEnd"),
        };
      });
      expect(result.search.messages).toHaveLength(1);
      expect(result.search.messages[0]!.id).toBe(result.draft.id);
      expect(result.search.messages[0]!.preview.length).toBe(240);
      expect(result.search.messages[0]!.previewTruncated).toBe(true);
      expect(result.search.messages[0]!.textBytes).toBeGreaterThan(99000);
      expect(result.fullLength).toBeGreaterThan(99000);
      expect(result.fullHasMatch).toBe(true);
      draftUrl = result.draft.url;
      // Navigate to the unsent draft, then open its editor to review rather than sending it.
      await page.goto(draftUrl);
      await openDraftEditor(page);
      const editor = page.getByRole("region", { name: "Edit draft", exact: true });
      await expect(editor.getByRole("textbox", { name: "Subject", exact: true })).toHaveValue(
        "Agent prepared review",
      );
      await expect(editor.getByLabel("Message", { exact: true })).toHaveValue(/NeedleAtTheEnd/);
      await editor.getByRole("button", { name: "Close editor", exact: true }).click();
    });
    await step("an agent event link opens the current event and preserves its source", async () => {
      await page.goto(mailUrl);
      await page.waitForFunction(() =>
        Boolean(
          (window as Window & { senloAgentTools?: Record<string, unknown> }).senloAgentTools
            ?.senlo_create_event,
        ),
      );
      const data = await page.evaluate(async (sourceMailId) => {
        const tools = (
          window as Window & {
            senloAgentTools?: Record<string, { execute(input: unknown): Promise<unknown> }>;
          }
        ).senloAgentTools!;
        return (await tools.senlo_create_event!.execute({
          title: "Agent link meeting",
          start: "2026-10-31T23:30:00Z",
          end: "2026-11-01T00:30:00Z",
          timezone: "UTC",
          sourceMailId,
        })) as { event: { url: string } };
      }, source);
      eventUrl = data.event.url;
      await page.goto(eventUrl);
      await expect(page.getByRole("dialog", { name: "Edit event", exact: true })).toBeVisible();
      await expect(page.getByLabel("Event title")).toHaveValue("Agent link meeting");
      await expect(page.getByLabel("Keep conversation link")).toBeChecked();
      await page
        .getByRole("dialog", { name: "Edit event", exact: true })
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
    });
    await step("browser back to a message link closes the newer event editor", async () => {
      await page.goto(mailUrl);
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await page.evaluate((url) => {
        const link = document.createElement("a");
        link.href = url;
        link.textContent = "Open event from agent";
        (document.body as unknown as HTMLElement).appendChild(link);
      }, eventUrl);
      await page.getByRole("link", { name: "Open event from agent", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Edit event", exact: true })).toBeVisible();
      await page
        .getByRole("link", { name: "Open event from agent", exact: true })
        .evaluate((link) => link.remove());
      await page.goBack();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("dialog", { name: "Edit event", exact: true })).toHaveCount(0);
    });
    await step("a signed-out result link continues to its message after sign-in", async () => {
      if (await page.getByRole("button", { name: "Toggle navigation" }).isVisible())
        await page.getByRole("button", { name: "Toggle navigation" }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
      await page.goto(mailUrl);
      await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
      expect(new URL(page.url()).searchParams.get("next")).toBe(
        new URL(mailUrl).pathname + new URL(mailUrl).search,
      );
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
    });
    await step("a result link switches back from another authorized workspace", async () => {
      await page.goto("/app/new-organization");
      await page.getByLabel("Organization name", { exact: true }).fill("Agent alternate workspace");
      await page.getByRole("button", { name: "Create organization", exact: true }).click();
      // A new workspace opens on its inbox (Team is hidden, ADR 0252).
      await expect(page).toHaveURL(/\/app$/);
      await page.goto(mailUrl);
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      const phone = await page.getByRole("button", { name: "Toggle navigation" }).isVisible();
      if (phone) await page.getByRole("button", { name: "Toggle navigation" }).click();
      await expect(page.getByRole("combobox", { name: "Organization", exact: true })).toHaveValue(
        workspace,
      );
      if (phone) await page.getByRole("button", { name: "Close navigation", exact: true }).click();
    });
    await step(
      "a pending browser tool cannot return a result after workspace switching",
      async () => {
        let release!: () => void, started!: () => void;
        const gate = new Promise<void>((done) => {
          release = done;
        });
        const intercepted = new Promise<void>((done) => {
          started = done;
        });
        await page.route(`**/api/mail/${source}`, async (route) => {
          const response = await route.fetch();
          started();
          await gate;
          await route.fulfill({ response });
        });
        const pending = page.evaluate(async (id) => {
          const tools = (
            window as Window & {
              senloAgentTools?: Record<string, { execute(input: unknown): Promise<unknown> }>;
            }
          ).senloAgentTools!;
          try {
            return { data: await tools.senlo_read_email!.execute({ id }), error: null };
          } catch (error) {
            return {
              data: null,
              error: {
                name: error instanceof Error ? error.name : "UnknownError",
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }, source);
        try {
          await intercepted;
          const phone = await page.getByRole("button", { name: "Toggle navigation" }).isVisible();
          if (phone) await page.getByRole("button", { name: "Toggle navigation" }).click();
          await page
            .getByRole("combobox", { name: "Organization", exact: true })
            .selectOption({ label: "Agent alternate workspace" });
          if (phone)
            await page.getByRole("button", { name: "Close navigation", exact: true }).click();
          await expect(
            page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
          ).toBeVisible();
          release();
          const result = await pending;
          expect(result.data).toBeNull();
          // Whether the shared transport aborts the held request or the browser-tool
          // guard rejects its late result, the agent receives the same conflict.
          expect(result.error?.name).toBe("Error");
          expect(JSON.parse(result.error!.message)).toEqual({
            error: {
              code: "conflict",
              message: "Workspace changed.",
              retryable: true,
              next: "Run the tool again in the current workspace.",
            },
          });
        } finally {
          release();
          await pending;
          await page.unroute(`**/api/mail/${source}`);
        }
      },
    );
    await step("missing access and missing messages produce clear link errors", async () => {
      await page.goto("/app?workspace=unavailable-agent-workspace&mail=" + source);
      await expect(page.getByRole("alert")).toContainText(
        "This workspace is unavailable or you no longer have access.",
      );
      await page.goto(`/app?workspace=${workspace}&mail=absent-agent-link`);
      await expect(
        page.getByRole("alert").filter({ hasText: "Message not found." }).first(),
      ).toBeVisible();
    });
    note(
      "Registered WebMCP handlers use a compatible local test bridge. Body matching, previews and returned links use the assembled owned Worker. No email is sent and this does not establish native client compatibility.",
    );
  },
});
