import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { getNotionSettings, disconnectNotionConnection } from "../../src/core/contracts/notion.ts";
import * as captured from "../../src/core/contracts/notion-captured.ts";
import { sidebarApp } from "../lib/settings-menu.ts";

export default defineFlow({
  name: "notion-tasks",
  description:
    "Explicit local captured provider: review a destination and selected email fields, retain task receipts after reload, reconcile lost acceptance, and permit a fresh attempt only after definite refusal.",
  expected: {
    responses: [{ status: 503, path: /^\/api\/tasks$/ }],
    console: [/status of 503.*\/api\/tasks\?/],
  },
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("task-owner"),
      sources: string[] = [],
      posts: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && /^\/api\/mail\/[^/]+\/notion-task$/.test(path))
        posts.push(path);
    });
    const panel = () => page.getByRole("region", { name: "Notion task", exact: true });
    const audit = async () => {
      const result = await page.request.get(captured.getCapturedNotionAudit.path);
      expect(result.status()).toBe(200);
      return captured.getCapturedNotionAudit.response.parse(await result.json());
    };
    async function outcome(next: "accept_unknown" | "refuse" | "unknown") {
      expect(
        (
          await page.request.post(captured.setCapturedNotionOutcome.path, { data: { next } })
        ).status(),
      ).toBe(200);
    }
    async function open(index: number) {
      await page.goto(`/app?mail=${sources[index]}`);
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Notion task", exact: true }).click();
      await expect(panel()).toBeVisible();
      await expect(
        panel().getByRole("button", { name: "Refresh task status", exact: true }),
      ).toBeEnabled();
    }
    async function review(title: string) {
      await panel().getByLabel("Task title", { exact: true }).fill(title);
      await panel().getByLabel("Notes to share", { exact: true }).fill("Only these selected notes");
      await panel().getByRole("button", { name: "Review task", exact: true }).click();
      await expect(
        panel().getByRole("region", { name: "Review Notion task", exact: true }),
      ).toBeVisible();
    }
    await step(
      "a verified local owner seeds the labeled captured account without contacting Notion",
      async () => {
        await page.goto("/sign-up");
        await page.getByLabel("Name", { exact: true }).fill("Task preview owner");
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByLabel("Password", { exact: true }).fill("notion-preview-1234");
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
        await expect(
          page.getByRole("button", { name: "Reconnect Notion", exact: true }),
        ).toBeDisabled();
        expect((await audit()).pages).toHaveLength(0);
      },
    );
    await step(
      "search and typed field review precede explicitly saving the task destination",
      async () => {
        await page.getByLabel("Search shared Notion databases", { exact: true }).fill("tasks");
        await page.getByRole("button", { name: "Find databases", exact: true }).click();
        await page.getByRole("button", { name: "Use ReSynapse tasks", exact: true }).click();
        await page.getByLabel("Project", { exact: true }).selectOption("project");
        await page.getByLabel("Assignees", { exact: true }).selectOption("people");
        await page.getByLabel("Due date", { exact: true }).selectOption("due");
        await page.getByRole("button", { name: "Review destination", exact: true }).click();
        const preview = page.getByRole("region", {
          name: "Review Notion destination",
          exact: true,
        });
        await expect(preview).toContainText("Recovery reference");
        await preview.getByRole("button", { name: "Save task destination", exact: true }).click();
        await expect(
          page.getByRole("button", { name: "Pause task creation", exact: true }),
        ).toBeVisible();
        expect((await audit()).pages).toHaveLength(0);
        await expect(sidebarApp(page, "Tasks")).toBeVisible();
      },
    );
    await step(
      "the empty Tasks view offers email creation for its connected task app",
      async () => {
        await page.goto("/app/tasks");
        await expect(
          page.getByRole("heading", { name: "No tasks from email yet", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: "Choose an email", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("link", { name: "Connect a task app", exact: true }),
        ).toHaveCount(0);
      },
    );
    await step("historical email import creates no Notion pages", async () => {
      const boxes = await page.request.get("/api/mailboxes");
      expect(boxes.status()).toBe(200);
      const boxId = (await boxes.json()).mailboxes[0].id;
      const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
      for (let index = 0; index < 4; index++) {
        const id = randomUUID(),
          original = Buffer.from(
            [
              "From: sender@example.test",
              "To: archive@example.test",
              "Bcc: PRIVATE-BCC@example.test",
              `Subject: Historical task source ${index + 1}`,
              `Message-ID: <task-${id}@example.test>`,
              "Date: Mon, 01 Jan 2024 09:30:00 +0000",
              "Content-Type: text/plain; charset=utf-8",
              "",
              "PRIVATE-FULL-BODY",
            ].join("\r\n"),
          );
        expect(
          (
            await page.request.post("/api/mail-imports", {
              data: {
                id,
                mailboxId: boxId,
                name: `Task source ${index}`,
                source: "eml",
                expectedCount: 1,
                metadata: "{}",
              },
            })
          ).status(),
        ).toBe(200);
        const registration = await page.request.post(`/api/mail-imports/${id}/entries`, {
          data: {
            entries: [
              {
                sourceKey: hash(Buffer.from(id)),
                filename: `${id}.eml`,
                sha256: hash(original),
                size: original.length,
                metadata: "{}",
                folder: "inbox",
                originFolder: "inbox",
                receivedAt: "2024-01-01T09:30:00.000Z",
                unread: false,
                starred: false,
                labels: [],
              },
            ],
          },
        });
        expect(registration.status()).toBe(200);
        const entry = (await registration.json()).entries[0];
        const upload = await page.request.put(
          `/api/mail-imports/${id}/entries/${entry.id}/content`,
          { data: original, headers: { "content-type": "application/octet-stream" } },
        );
        expect(upload.status()).toBe(200);
        sources.push((await upload.json()).entry.mailId);
        expect(
          (await page.request.post(`/api/mail-imports/${id}/complete`, { data: {} })).status(),
        ).toBe(200);
      }
      expect((await audit()).pages).toHaveLength(0);
      expect(posts).toHaveLength(0);
    });
    await step(
      "review shows chosen project, assignee, date and notes before any page is created",
      async () => {
        await open(0);
        await expect(panel().getByLabel("Notes to share", { exact: true })).toHaveValue("");
        await panel().getByRole("button", { name: "Load projects", exact: true }).click();
        await panel().getByLabel("Project", { exact: true }).selectOption({ label: "Client work" });
        await panel().getByRole("button", { name: "Load people", exact: true }).click();
        await panel().getByLabel("Alex Preview", { exact: true }).check();
        await panel().getByLabel("Due date", { exact: true }).fill("2026-10-25");
        await review("Prepare a reviewed proposal");
        const preview = panel().getByRole("region", { name: "Review Notion task", exact: true });
        await expect(preview).toContainText("Client work");
        await expect(preview).toContainText("Alex Preview");
        await expect(preview).toContainText("2026-10-25");
        expect((await audit()).pages).toHaveLength(0);
        expect(posts).toHaveLength(0);
      },
    );
    await step("confirmation creates one page containing exactly the reviewed fields", async () => {
      await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
      await expect(
        panel().getByRole("heading", { name: "Task created", exact: true }),
      ).toBeVisible();
      const saved = await audit();
      expect(saved.pages).toHaveLength(1);
      expect(saved.pages[0]!.snapshot).toMatchObject({
        title: "Prepare a reviewed proposal",
        notes: "Only these selected notes",
        dueDate: "2026-10-25",
      });
      expect(saved.pages[0]!.snapshot.projectId).toBeTruthy();
      expect(saved.pages[0]!.snapshot.assigneeIds).toHaveLength(1);
      expect(new URL(saved.pages[0]!.snapshot.sourceUrl).searchParams.get("mail")).toBe(sources[0]);
      expect(JSON.stringify(saved)).not.toMatch(/PRIVATE-BCC|PRIVATE-FULL-BODY/);
      expect(posts).toHaveLength(1);
      await expect(
        panel().getByRole("link", { name: "Open task in Notion", exact: true }),
      ).toHaveCount(0);
    });
    await step(
      "the source conversation keeps its created task and exact receipt inline",
      async () => {
        await panel().getByRole("button", { name: "Close editor", exact: true }).click();
        const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
        const row = linked.getByRole("button", {
          name: "Review linked task Prepare a reviewed proposal",
          exact: true,
        });
        await expect(row).toContainText("Task created");
        await expect(row).toContainText("Due 2026-10-25");
        await row.focus();
        await page.keyboard.press("Enter");
        const receipt = linked.getByRole("region", { name: "Task receipt", exact: true });
        await expect(receipt).toBeFocused();
        await expect(receipt.getByText("Task created", { exact: true })).toBeVisible();
        await expect(receipt).toContainText("Only these selected notes");
        await receipt.getByRole("button", { name: "Refresh receipt", exact: true }).click();
        await expect(
          receipt.getByRole("button", { name: "Refresh receipt", exact: true }),
        ).toBeEnabled();
        await receipt.getByRole("button", { name: "Close task receipt", exact: true }).click();
        await expect(row).toBeFocused();

        expect(posts).toHaveLength(1);
      },
    );
    await step("an unavailable source status stays visible until explicitly checked", async () => {
      let fail = true;
      await page.route("**/api/tasks?*", async (route) => {
        if (
          fail &&
          new URL(route.request().url()).searchParams.get("sourceMailId") === sources[0]
        ) {
          fail = false;
          await route.fulfill({
            status: 503,
            json: {
              error: { code: "unavailable", message: "Task status is temporarily unavailable." },
            },
          });
        } else await route.continue();
      });
      await page.goto(`/app?mail=${sources[0]}`);
      const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
      await expect(linked.getByRole("alert")).toContainText(
        "Task status is temporarily unavailable.",
      );
      await expect(linked.locator(".mail-linked-task")).toHaveCount(0);
      await linked
        .getByRole("button", { name: "Check linked tasks", exact: true })
        .scrollIntoViewIfNeeded();
      await expect(linked.getByRole("alert")).toBeInViewport({ ratio: 1 });
    });
    await step(
      "checking source status reads its saved task and restores keyboard focus",
      async () => {
        const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
        const before = posts.length;
        await linked.getByRole("button", { name: "Check linked tasks", exact: true }).click();
        const row = linked.getByRole("button", {
          name: "Review linked task Prepare a reviewed proposal",
          exact: true,
        });
        await expect(row).toBeFocused();
        await expect(row).toContainText("Task created");
        expect(posts).toHaveLength(before);
        await page.unroute("**/api/tasks?*");
      },
    );
    await step("reload restores a created receipt without repeating the page write", async () => {
      await open(0);
      await expect(
        panel().getByRole("heading", { name: "Task created", exact: true }),
      ).toBeVisible();
      expect((await audit()).pages).toHaveLength(1);
      expect(posts).toHaveLength(1);
    });
    await step(
      "a lost acceptance survives reload and explicit checking adopts its existing page",
      async () => {
        await outcome("accept_unknown");
        await open(1);
        await review("Recover a lost acceptance");
        await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
        await expect(
          panel().getByRole("button", { name: "Check Notion for task", exact: true }),
        ).toBeVisible();
        expect((await audit()).pages).toHaveLength(2);
        await open(1);
        await expect(
          panel().getByRole("button", { name: "Review another attempt", exact: true }),
        ).toHaveCount(0);
        await page.goto("/app/tasks");
        await expect(page.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
        await page
          .getByRole("button", { name: "Review task Recover a lost acceptance", exact: true })
          .click();
        const receipt = page.getByRole("region", { name: "Task receipt", exact: true });
        await expect(
          receipt.getByText("Task creation is uncertain", { exact: true }),
        ).toBeVisible();
        await receipt.getByRole("button", { name: "Check Notion for task", exact: true }).click();
        await expect(receipt.getByText("Task created", { exact: true })).toBeVisible();
        await expect(page.locator(".task-row")).toHaveCount(2);
        await open(1);
        await expect(
          panel().getByRole("heading", { name: "Task created", exact: true }),
        ).toBeVisible();
        expect((await audit()).pages).toHaveLength(2);
        expect(posts).toHaveLength(2);
      },
    );
    await step(
      "a definite refusal requires a fresh review and explicit confirmation before retry",
      async () => {
        await outcome("refuse");
        await open(2);
        await review("Retry only a confirmed refusal");
        await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
        await panel().getByRole("button", { name: "Review another attempt", exact: true }).click();
        expect((await audit()).pages).toHaveLength(2);
        await review("Reviewed retry after refusal");
        await panel().getByRole("button", { name: "Create another attempt", exact: true }).click();
        await expect(
          panel().getByRole("heading", { name: "Task created", exact: true }),
        ).toBeVisible();
        expect((await audit()).pages).toHaveLength(3);
      },
    );
    await step(
      "an empty check keeps an unknown task locked and readable in dark mode",
      async () => {
        await outcome("unknown");
        await open(3);
        await review("Do not blindly retry an unknown task");
        await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
        await panel().getByRole("button", { name: "Check Notion for task", exact: true }).click();
        await expect(panel()).toContainText("even if a search finds nothing.");
        await expect(
          panel().getByRole("button", { name: "Review another attempt", exact: true }),
        ).toHaveCount(0);
        await page.emulateMedia({ colorScheme: "dark" });
        await open(3);
        await expect(panel()).toContainText("Saved recovery reference");
        expect(
          await panel().evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
        expect((await audit()).pages).toHaveLength(3);
      },
    );
    await step(
      "workspace task view keeps canonical tasks and unknown recovery together",
      async () => {
        await page.goto("/app/tasks");
        await expect(page.locator(".task-row")).toHaveCount(4);
        await expect(sidebarApp(page, "Tasks")).toHaveAttribute("aria-current", "page");
        await expect(page.getByRole("link", { name: "Open in Notion", exact: true })).toHaveCount(
          0,
        );
        await page.getByLabel("Task status", { exact: true }).selectOption("needs_review");
        await expect(page.locator(".task-row")).toHaveCount(1);
        await page
          .getByRole("button", {
            name: "Review task Do not blindly retry an unknown task",
            exact: true,
          })
          .click();
        const receipt = page.getByRole("region", { name: "Task receipt", exact: true });
        await expect(receipt).toContainText("We couldn't confirm this task was created");
        const beforePosts = posts.length;
        await receipt.getByRole("button", { name: "Check Notion for task", exact: true }).click();
        await expect(
          receipt.getByText("Task creation is uncertain", { exact: true }),
        ).toBeVisible();
        await expect(
          receipt.getByRole("button", { name: "Refresh receipt", exact: true }),
        ).toBeEnabled();
        expect(posts).toHaveLength(beforePosts);
        expect((await audit()).pages).toHaveLength(3);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        ).toBe(true);
      },
    );
    await step("task receipt returns to its original owned conversation", async () => {
      await page
        .getByRole("region", { name: "Task receipt", exact: true })
        .getByRole("link", { name: "Open source email", exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: "Historical task source 4", exact: true }),
      ).toBeVisible();
    });
    await step(
      "unknown task recovery stays in its email without creating another page",
      async () => {
        const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
        await linked
          .getByRole("button", {
            name: "Review linked task Do not blindly retry an unknown task",
            exact: true,
          })
          .click();
        const receipt = linked.getByRole("region", { name: "Task receipt", exact: true });
        await expect(
          receipt.getByText("Task creation is uncertain", { exact: true }),
        ).toBeVisible();
        const before = posts.length;
        await receipt.getByRole("button", { name: "Check Notion for task", exact: true }).click();
        await expect(
          receipt.getByRole("button", { name: "Refresh receipt", exact: true }),
        ).toBeEnabled();
        await expect(
          receipt.getByText("Task creation is uncertain", { exact: true }),
        ).toBeVisible();
        await expect(linked.locator(".mail-linked-task")).toHaveCount(1);
        expect(posts).toHaveLength(before);
        await receipt
          .getByRole("button", { name: "Close task receipt", exact: true })
          .scrollIntoViewIfNeeded();

        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        ).toBe(true);
      },
    );
    await step(
      "turning off the task tab preserves the connected app and task history",
      async () => {
        await page.goto("/app/integrations");
        const notion = page.getByRole("region", { name: "Notion", exact: true });
        await expect(notion.getByLabel("Show Tasks in the sidebar", { exact: true })).toBeEnabled();
        await notion.getByLabel("Show Tasks in the sidebar", { exact: true }).uncheck();
        await expect(sidebarApp(page, "Tasks")).toHaveCount(0);
        await expect(page.getByText("Layout saved across devices.", { exact: true })).toBeVisible();
        await page.reload();
        await expect(
          notion.getByLabel("Show Tasks in the sidebar", { exact: true }),
        ).not.toBeChecked();
        await expect(
          notion.getByRole("link", { name: "Manage Notion", exact: true }),
        ).toBeVisible();
        await page.emulateMedia({ colorScheme: "light" });
        await page.goto("/app/tasks");
        await expect(page.locator(".task-row")).toHaveCount(4);
        await expect(sidebarApp(page, "Tasks")).toHaveAttribute("aria-current", "page");
        expect((await audit()).pages).toHaveLength(3);
      },
    );
    await step(
      "mail details apply selected task fields without selecting a Notion project or creating a page",
      async () => {
        const boxes = await page.request.get("/api/mailboxes");
        expect(boxes.status()).toBe(200);
        const mailboxId = (await boxes.json()).mailboxes[0].id;
        const response = await page.request.post("/api/dev/forwarding", {
          data: { mailboxId, details: "match", mode: "held" },
        });
        expect(response.status()).toBe(200);
        const fixture = (await response.json()) as { mailId: string; deliveryIds: string[] };
        expect(fixture.deliveryIds).toEqual([]);
        sources.push(fixture.mailId);
        await open(4);
        const title = panel().getByLabel("Task title", { exact: true }),
          notes = panel().getByLabel("Notes to share", { exact: true }),
          date = panel().getByLabel("Due date", { exact: true }),
          project = panel().getByLabel("Project", { exact: true }),
          priorPosts = posts.length;
        await title.fill("Human task title");
        await notes.fill("Human task notes");
        await panel().getByText("Mail facts", { exact: true }).click();
        await panel().getByRole("button", { name: "Load mail facts", exact: true }).click();
        await expect(panel().getByRole("button", { name: "Use title", exact: true })).toBeVisible();
        await expect(title).toHaveValue("Human task title");
        await expect(notes).toHaveValue("Human task notes");
        await expect(date).toHaveValue("");
        await panel().getByRole("button", { name: "Use title", exact: true }).click();
        await expect(title).toHaveValue("Review contract");
        await panel().getByRole("button", { name: "Use due date", exact: true }).click();
        await expect(date).toHaveValue("2026-11-02");
        await panel().getByRole("button", { name: "Use project reference", exact: true }).click();
        await expect(notes).toHaveValue("Human task notes\nProject reference: RES-42");
        await expect(project).toHaveValue("");
        await panel().getByRole("button", { name: "Review task", exact: true }).click();
        const review = panel().getByRole("region", { name: "Review Notion task", exact: true });
        await expect(review).toContainText("Review contract");
        await expect(review).toContainText("2026-11-02");
        await expect(review).toContainText("Human task notes");
        await expect(review).toContainText("Project reference: RES-42");
        expect(posts).toHaveLength(priorPosts);
        expect((await audit()).pages).toHaveLength(3);
      },
    );
    await step(
      "a recorded task replaces its creation suggestion after the editor closes",
      async () => {
        await panel().getByRole("button", { name: "Create Notion task", exact: true }).click();
        await expect(
          panel().getByRole("heading", { name: "Task created", exact: true }),
        ).toBeVisible();
        await panel().getByRole("button", { name: "Close editor", exact: true }).click();
        const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
        await expect(
          linked.getByRole("button", { name: "Review linked task Review contract", exact: true }),
        ).toBeVisible();
        await linked
          .getByRole("button", { name: "Review linked task Review contract", exact: true })
          .scrollIntoViewIfNeeded();
        await expect(
          page.getByRole("region", { name: "Suggested next steps", exact: true }),
        ).toHaveCount(0);
        expect((await audit()).pages).toHaveLength(4);
      },
    );
    await step("disconnected task apps keep a discoverable owned history and receipt", async () => {
      const settingsResponse = await page.request.get(getNotionSettings.path);
      expect(settingsResponse.status()).toBe(200);
      const settings = getNotionSettings.response.parse(await settingsResponse.json());
      expect(settings.connection).toBeTruthy();
      const disconnect = await page.request.post(disconnectNotionConnection.path, {
        data: { id: settings.connection!.id, revision: settings.connection!.revision },
      });
      expect(disconnect.status()).toBe(200);
      await page.goto("/app/integrations");
      await expect(sidebarApp(page, "Tasks")).toHaveCount(0);
      await page
        .getByRole("region", { name: "Notion", exact: true })
        .getByRole("link", { name: "Task history", exact: true })
        .click();
      await expect(page.locator(".task-row")).toHaveCount(5);
      await page
        .getByRole("button", {
          name: "Review task Do not blindly retry an unknown task",
          exact: true,
        })
        .click();
      await expect(
        page
          .getByRole("region", { name: "Task receipt", exact: true })
          .getByText("Task creation is uncertain", { exact: true }),
      ).toBeVisible();
      await page.goto(`/app?mail=${sources[3]}`);
      const linked = page.getByRole("region", { name: "Linked tasks", exact: true });
      await linked
        .getByRole("button", {
          name: "Review linked task Do not blindly retry an unknown task",
          exact: true,
        })
        .click();
      await expect(
        linked
          .getByRole("region", { name: "Task receipt", exact: true })
          .getByText("Task creation is uncertain", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await expect(page.getByRole("button", { name: "Notion task", exact: true })).toHaveCount(0);
      expect((await audit()).pages).toHaveLength(4);
      await linked
        .getByRole("button", { name: "Close task receipt", exact: true })
        .scrollIntoViewIfNeeded();
    });
    note(
      "Local simulation only: synthetic workspace/people/projects and captured pages. Audit reads are batched between provider writes under the unchanged capture limiter. One source-status GET is intercepted with 503; its explicit retry uses the real Worker. No configured OAuth, real Notion page or native device evidence is claimed.",
    );
  },
});
