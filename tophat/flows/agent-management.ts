import { expect } from "../lib/expect.ts";
import { openDraftEditor } from "../lib/draft-editor.ts";
import { defineFlow } from "../lib/flow.ts";

type Tool = { name: string; execute(input: unknown): Promise<unknown> };
type DraftReceipt = {
  operation: {
    id: string;
    appliedRevision: number;
    url: string;
    available: boolean;
    text?: string;
  };
};
type Receipt = {
  message: {
    id: string;
    categoryId: string | null;
    folder: string;
    url: string;
    text?: string;
    subject?: string;
  };
};
export default defineFlow({
  name: "agent-management",
  description:
    "Actual browser tools organize messages and edit drafts with immediate reader refresh, retained mail after category removal and cancelled refresh after sign-out.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/mail\/[^/]+\/classify$/ }],
    console: [/status of 503.*\/api\/mail\/[^/]+\/classify/],
  },
  async run({ page, step, uniqueEmail, note }) {
    await page.addInitScript(() => {
      const tools: Record<string, Tool> = {};
      (window as Window & { senloManagementTools?: Record<string, Tool> }).senloManagementTools =
        tools;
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
          const tools = (window as Window & { senloManagementTools?: Record<string, Tool> })
            .senloManagementTools;
          return tools![name]!.execute(input);
        },
        { name, input },
      ) as Promise<T>;
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation" });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).click();
    };
    let source = "",
      categoryId = "",
      box = "",
      draft = "";
    await step(
      "agent organization updates the selected conversation without losing its reader",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Agent Management Tester");
        await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("agent-management"));
        await page.getByLabel("Password", { exact: true }).fill("tophat-password-1234");
        await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
        await page
          .getByRole("button", { name: "Read A little space to think", exact: true })
          .click();
        const search = await tool<{ messages: { id: string }[] }>("senlo_search_emails", {
          query: "nina@example.test",
        });
        source = search.messages[0]!.id;
        const created = await tool<{ category: { id: string } }>("senlo_create_category", {
          name: "Agent planning",
          color: "blue",
        });
        categoryId = created.category.id;
        const result = await tool<Receipt>("senlo_update_email", {
          id: source,
          changes: { starred: true, categoryId },
        });
        expect(result.message.text).toBeUndefined();
        expect(result.message.subject).toBeUndefined();
        await expect(
          page.getByRole("heading", { name: "A little space to think", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Unstar message", exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("combobox", { name: "Message category" })).toHaveValue(
          categoryId,
        );
      },
    );
    await step(
      "renaming a category keeps its assignment and refreshes the selected label",
      async () => {
        await tool("senlo_edit_category", {
          id: categoryId,
          name: "Agent projects",
          description: "Project discussions",
          color: "rose",
        });
        await expect(
          page
            .getByRole("combobox", { name: "Message category" })
            .getByRole("option", { name: "Agent projects", exact: true }),
        ).toHaveJSProperty("selected", true);
        const read = await tool<Receipt>("senlo_read_email", { id: source });
        expect(read.message.categoryId).toBe(categoryId);
      },
    );
    await step("an agent can create and revise a partial draft for human review", async () => {
      const boxes = await tool<{ mailboxes: { id: string }[] }>("senlo_list_mailboxes");
      box = boxes.mailboxes[0]!.id;
      const intent = {
        requestId: crypto.randomUUID(),
        mailboxId: box,
        subject: "Agent draft",
        text: "First idea",
        replyToId: source,
      };
      const result = await tool<DraftReceipt>("senlo_create_draft", intent);
      const repeated = await tool<DraftReceipt>("senlo_create_draft", intent);
      expect(repeated.operation).toEqual(result.operation);
      const recovered = await tool<DraftReceipt>("senlo_get_draft_operation", {
        requestId: intent.requestId,
      });
      expect(recovered.operation).toEqual(result.operation);
      const registered = await page.evaluate(() =>
        Object.keys(
          (window as Window & { senloManagementTools?: Record<string, unknown> })
            .senloManagementTools ?? {},
        ),
      );
      expect(registered.some((name) => /send|upload|attach_file|remove_file/.test(name))).toBe(
        false,
      );
      draft = result.operation.id;
      await nav("Drafts");
      await page.getByRole("button", { name: "Read Agent draft", exact: true }).click();
      const edited = await tool<DraftReceipt>("senlo_edit_draft", {
        requestId: crypto.randomUUID(),
        expectedRevision: result.operation.appliedRevision,
        id: draft,
        mailboxId: box,
        subject: "Agent revised draft",
        text: "A revised idea to review",
        replyToId: source,
      });
      expect(edited.operation.id).toBe(draft);
      expect(edited.operation.text).toBeUndefined();
      expect(edited.operation.appliedRevision).toBe(result.operation.appliedRevision + 1);
      expect(edited.operation.url).toBe(result.operation.url);
      await expect(
        page.getByRole("heading", { name: "Agent revised draft", exact: true }),
      ).toBeVisible();
      // The clean editor takes the revision, so the reader drops its duplicate copy.
      await expect(
        page
          .getByRole("region", { name: "Edit draft", exact: true })
          .getByRole("textbox", { name: "Message", exact: true }),
      ).toHaveValue("A revised idea to review");
      await expect(page.getByRole("button", { name: "Edit draft", exact: true })).toHaveCount(0);
    });
    await step(
      "an agent revision reaches the clean editor after an in-progress upload",
      async () => {
        const editor = page.getByRole("region", { name: "Edit draft", exact: true });
        const message = editor.getByRole("textbox", { name: "Message", exact: true });
        const original = "A revised idea to review",
          revised = "A revised idea after file work";
        const current = await tool<{ message: { sendRevision: number } }>("senlo_read_email", {
          id: draft,
        });
        let uploads = 0,
          releaseUpload = () => {};
        const uploadGate = new Promise<void>((resolve) => {
          releaseUpload = resolve;
        });
        const uploadPath = `**/api/mail/${draft}/attachments/content`;
        await page.route(uploadPath, async (route) => {
          if (route.request().method() === "POST" && ++uploads === 1) await uploadGate;
          await route.continue();
        });
        try {
          await expect(message).toHaveValue(original);
          await editor.getByLabel("Attach a file", { exact: true }).setInputFiles({
            name: "agent-review.bin",
            mimeType: "application/octet-stream",
            buffer: Buffer.from([0, 1, 254, 255]),
          });
          await expect.poll(() => uploads).toBe(1);
          await expect(message).toBeDisabled();
          const edited = await tool<DraftReceipt>("senlo_edit_draft", {
            requestId: crypto.randomUUID(),
            expectedRevision: current.message.sendRevision,
            id: draft,
            mailboxId: box,
            subject: "Agent revised draft",
            text: revised,
            replyToId: source,
          });
          expect(edited.operation.appliedRevision).toBe(current.message.sendRevision + 1);
          await expect(
            page
              .getByRole("region", { name: "Message reader" })
              .getByText(revised, { exact: true }),
          ).toBeVisible();
          await expect(message).toBeDisabled();
          await expect(message).toHaveValue(original);
          releaseUpload();
          await expect(message).toBeEnabled();
          await expect(message).toHaveValue(revised);
          await expect(
            editor.getByRole("button", { name: "Download agent-review.bin", exact: true }),
          ).toBeEnabled();
          expect(uploads).toBe(1);
          const files = await tool<{ attachments: { filename: string; size: number }[] }>(
            "senlo_list_email_files",
            { id: draft },
          );
          expect(files.attachments).toHaveLength(1);
          expect(files.attachments[0]).toMatchObject({ filename: "agent-review.bin", size: 4 });
          const saved = await tool<{ message: { sendRevision: number } }>("senlo_read_email", {
            id: draft,
          });
          // One agent revision and one file publication; editor refresh never saves again.
          expect(saved.message.sendRevision).toBe(edited.operation.appliedRevision + 1);
        } finally {
          releaseUpload();
          await page.unroute(uploadPath);
        }
      },
    );
    await step(
      "moving and restoring an agent draft retains its original folder and content",
      async () => {
        await tool("senlo_update_email", { id: draft, changes: { folder: "trash" } });
        await expect(
          page.getByRole("heading", { name: "Agent revised draft", exact: true }),
        ).toBeVisible();
        const restored = await tool<Receipt>("senlo_restore_email", { id: draft });
        expect(restored.message.folder).toBe("drafts");
        await expect(
          page.getByRole("button", {
            name: "Read Agent revised draft",
            exact: true,
            includeHidden: true,
          }),
        ).toHaveCount(1);
        await openDraftEditor(page);
        const editor = page.getByRole("region", { name: "Edit draft", exact: true });
        await expect(editor.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(
          "A revised idea after file work",
        );
        await expect(
          editor.getByRole("button", { name: "Download agent-review.bin", exact: true }),
        ).toBeEnabled();
      },
    );
    await step(
      "category removal keeps mail and unavailable AI gives an actionable tool error",
      async () => {
        await tool("senlo_remove_category", { id: categoryId });
        const read = await tool<Receipt>("senlo_read_email", { id: source });
        expect(read.message.categoryId).toBeNull();
        const error = await page.evaluate(async (id) => {
          const tools = (window as Window & { senloManagementTools?: Record<string, Tool> })
            .senloManagementTools;
          try {
            await tools!.senlo_classify_email!.execute({ id });
            return "unexpected success";
          } catch (caught) {
            return caught instanceof Error ? caught.message : String(caught);
          }
        }, source);
        expect(error).toContain("Connect Cloudflare AI");
        await expect(
          page.getByRole("heading", { name: "Agent revised draft", exact: true }),
        ).toBeVisible();
      },
    );
    await step(
      "a completed old tool write cannot refresh private views after sign-out",
      async () => {
        let release!: () => void;
        let responseReady = false;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reads = 0,
          signedOut = false;
        page.on("request", (request) => {
          if (
            signedOut &&
            request.method() === "GET" &&
            new URL(request.url()).pathname === "/api/mail"
          )
            reads++;
        });
        await page.route(`**/api/mail/${draft}`, async (route) => {
          if (route.request().method() !== "PATCH") {
            await route.continue();
            return;
          }
          const response = await route.fetch();
          responseReady = true;
          await gate;
          await route.fulfill({ response });
        });
        await page.evaluate((id) => {
          const host = window as Window & {
            senloManagementTools?: Record<string, Tool>;
            senloLateTool?: { name: string; message: string };
          };
          void host
            .senloManagementTools!.senlo_update_email!.execute({ id, changes: { starred: true } })
            .then(
              () => {
                host.senloLateTool = { name: "UnexpectedSuccess", message: "unexpected success" };
              },
              (caught: unknown) => {
                host.senloLateTool = {
                  name: caught instanceof Error ? caught.name : "UnknownError",
                  message: caught instanceof Error ? caught.message : String(caught),
                };
              },
            );
        }, draft);
        try {
          await expect.poll(() => responseReady).toBe(true);
          await nav("Sign out");
          await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
          signedOut = true;
          release();
          await page.waitForFunction(() =>
            Boolean(
              (window as Window & { senloLateTool?: { name: string; message: string } })
                .senloLateTool,
            ),
          );
          // Whether the shared transport aborts the obsolete response or the
          // browser-tool guard rejects it, the agent receives the same conflict.
          const late = await page.evaluate(
            () =>
              (window as Window & { senloLateTool?: { name: string; message: string } })
                .senloLateTool!,
          );
          expect(late.name).toBe("Error");
          expect(JSON.parse(late.message)).toEqual({
            error: {
              code: "conflict",
              message: "Workspace changed.",
              retryable: true,
              next: "Run the tool again in the current workspace.",
            },
          });
          expect(reads).toBe(0);
          await expect(
            page.getByRole("heading", { name: "Agent revised draft", exact: true }),
          ).toHaveCount(0);
        } finally {
          release();
          await page.unrouteAll({ behavior: "wait" });
        }
      },
    );
    note(
      "Actual WebMCP handlers run through a compatible local test bridge. AI-unavailable behavior is verified; successful live inference and hosted MCP clients remain unverified. No email was sent.",
    );
  },
});
