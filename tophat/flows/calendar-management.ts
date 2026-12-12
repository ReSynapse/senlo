import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { registerOAuthClient, oauthAuthorization } from "../lib/oauth-client.ts";

export default defineFlow({
  name: "calendar-management",
  description:
    "Edit a linked event, keep timezone and multi-day dates clear, page agent-created events, search, and remove with confirmation.",
  async run({ page, step, uniqueEmail, note, baseUrl }) {
    await page.addInitScript(() => {
      type Tool = { name: string; execute(input: unknown): Promise<unknown> };
      const tools: Record<string, Tool> = {};
      (window as Window & { senloCalendarTools?: Record<string, Tool> }).senloCalendarTools = tools;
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
    const nav = async (name: string) => {
      if (await page.getByRole("button", { name: "Toggle navigation" }).isVisible())
        await page.getByRole("button", { name: "Toggle navigation" }).click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    const dates = await page.evaluate(() => {
      const now = new Date(),
        y = now.getFullYear(),
        m = now.getMonth();
      return {
        start: new Date(Date.UTC(y, m, 0, 23)).toISOString().slice(0, 16),
        end: new Date(Date.UTC(y, m, 1, 2)).toISOString().slice(0, 16),
        pageStart: new Date(Date.UTC(y, m, 15, 10)).toISOString(),
        pageEnd: new Date(Date.UTC(y, m, 15, 11)).toISOString(),
      };
    });
    await step("a private calendar opens from a conversation", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Calendar Tester");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("calendar"));
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "Explore sample mail", exact: true }).click();
      await page.getByRole("button", { name: "Read A little space to think" }).click();
      await page.getByRole("button", { name: "More actions", exact: true }).click();
      await page.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(page.getByRole("region", { name: "Create event", exact: true })).toBeVisible();
      await expect(
        page
          .getByRole("region", { name: "Create event", exact: true })
          .getByRole("button", { name: "Create event", exact: true }),
      ).toBeInViewport();
      await page.getByLabel("Event title").fill("Month boundary review");
      await page.getByLabel("Starts", { exact: true }).fill(dates.start);
      await page.getByLabel("Ends", { exact: true }).fill(dates.end);
      await page.getByRole("combobox", { name: "Time zone", exact: true }).selectOption("UTC");
      await expect(page.getByLabel("Keep conversation link")).toBeChecked();
      await nav("Inbox");
      await expect(page.getByRole("button", { name: "Open calendar", exact: true })).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Create event", exact: true })).toBeVisible();
      await expect(page.getByLabel("Event title", { exact: true })).toHaveValue(
        "Month boundary review",
      );
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // Phones keep Settings in the navigation drawer.
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      const phone = await toggle.isVisible();
      if (phone) await toggle.click();
      await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeDisabled();
      if (phone) await page.getByRole("button", { name: "Close navigation", exact: true }).click();
    });
    await step("an event spans the month boundary in the selected timezone", async () => {
      await page
        .getByRole("region", { name: "Create event", exact: true })
        .getByRole("button", { name: "Create event", exact: true })
        .click();
      await expect(page.getByRole("region", { name: "Create event", exact: true })).toHaveCount(0);
      await nav("Calendar");
      await page.getByRole("button", { name: "Month", exact: true }).click();
      await page
        .getByRole("combobox", { name: "Calendar time zone", exact: true })
        .selectOption("UTC");
      await expect(
        page.getByRole("button", { name: "Edit event Month boundary review", exact: true }),
      ).toBeVisible();
      await expect(
        page
          .getByRole("group", { name: "Month calendar" })
          .getByRole("button", { name: /Month boundary review/ }),
      ).toHaveCount(2);
    });
    await step("editing uses the event timezone and keeps the conversation link", async () => {
      await page
        .getByRole("button", { name: "Edit event Month boundary review", exact: true })
        .click();
      await expect(page.getByRole("dialog", { name: "Edit event", exact: true })).toBeVisible();
      await expect(page.getByLabel("Starts", { exact: true })).toHaveValue(dates.start);
      await expect(page.getByRole("combobox", { name: "Time zone", exact: true })).toHaveValue(
        "UTC",
      );
      await page.getByLabel("Event title").fill("Rescheduled review");
      await page.getByLabel("Location", { exact: true }).fill("Remote studio");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Save changes", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Edit event Rescheduled review", exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Remote studio", { exact: true })).toBeVisible();
      await page
        .getByRole("combobox", { name: "Calendar time zone", exact: true })
        .selectOption("Asia/Tokyo");
      await expect(page.getByText(/UTC \(event time\)/)).toBeVisible();
    });
    await step("invalid date edits preserve form content for correction", async () => {
      await page
        .getByRole("button", { name: "Edit event Rescheduled review", exact: true })
        .click();
      await expect(page.getByRole("dialog", { name: "Edit event", exact: true })).toBeVisible();
      await page.getByLabel("Ends", { exact: true }).fill(dates.start);
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Save changes", exact: true })
        .click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
        "End must be after start.",
      );
      await expect(page.getByLabel("Event title")).toHaveValue("Rescheduled review");
      await expect(page.getByRole("dialog").getByRole("alert")).toBeInViewport();
      await expect(
        page.getByRole("dialog").getByRole("button", { name: "Save changes", exact: true }),
      ).toBeInViewport();
    });
    await step("the edited event still opens its source conversation", async () => {
      await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("button", { name: "View conversation", exact: true }).first().click();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: /Rescheduled review/ })).toBeVisible();
    });
    await step("browser calendar tools edit the same owned record", async () => {
      await page.waitForFunction(() =>
        Boolean(
          (window as Window & { senloCalendarTools?: Record<string, unknown> }).senloCalendarTools
            ?.senlo_edit_event,
        ),
      );
      await page.evaluate(async () => {
        type Tool = { execute(input: unknown): Promise<unknown> };
        const tools = (window as Window & { senloCalendarTools?: Record<string, Tool> })
          .senloCalendarTools!;
        const found = (await tools.senlo_list_events!.execute({ q: "Rescheduled review" })) as {
          events: { id: string; sourceMailId: string | null; revision: number }[];
        };
        const event = (await tools.senlo_read_event!.execute({ id: found.events[0]!.id })) as {
          event: Record<string, unknown>;
        };
        await tools.senlo_edit_event!.execute({
          ...event.event,
          title: "Agent reviewed meeting",
        });
      });
      // Large-calendar fixtures represent independent local edge clients; the real limiter stays enabled.
      if (new URL(baseUrl).hostname !== "localhost")
        throw new Error("The large-calendar fixture requires local development.");
      const clientGroup = Math.floor(Math.random() * 256),
        created: string[] = [];
      for (let i = 0; i < 55; i++) {
        if (i % 15 === 0)
          await page.context().setExtraHTTPHeaders({
            "cf-connecting-ip": `198.19.${clientGroup}.${Math.floor(i / 15) + 1}`,
          });
        created.push(
          await page.evaluate(
            async ({ i, start, end }) => {
              const tools = (
                window as Window & {
                  senloCalendarTools?: Record<
                    string,
                    { execute(input: unknown): Promise<unknown> }
                  >;
                }
              ).senloCalendarTools!;
              const r = (await tools.senlo_create_event!.execute({
                title: `Paging ${String(i).padStart(2, "0")}`,
                start,
                end,
                timezone: "UTC",
                location: "Agent studio",
              })) as { event: { id: string } };
              return r.event.id;
            },
            { i, start: dates.pageStart, end: dates.pageEnd },
          ),
        );
      }
      await page.evaluate(async (id) => {
        const tools = (
          window as Window & {
            senloCalendarTools?: Record<string, { execute(input: unknown): Promise<unknown> }>;
          }
        ).senloCalendarTools!;
        await tools.senlo_remove_event!.execute({ id });
      }, created[0]!);
      await expect(page.getByRole("button", { name: /Agent reviewed meeting/ })).toBeVisible();
    });
    await step("calendar paging explicitly loads events after the first fifty", async () => {
      await nav("Calendar");
      await page.getByRole("button", { name: "Month", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Load more events", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Load more events", exact: true }).click();
      await expect(page.getByRole("button", { name: "Load more events", exact: true })).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("button", { name: "Edit event Paging 54", exact: true }),
      ).toBeVisible();
      await page.getByRole("searchbox", { name: "Search events", exact: true }).fill("Paging 54");
      await page.getByRole("searchbox", { name: "Search events", exact: true }).press("Enter");
      await expect(page.getByRole("button", { name: "Clear search", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Edit event / })).toHaveCount(1);
      await expect(
        page.getByRole("button", { name: "Edit event Paging 54", exact: true }),
      ).toBeVisible();
    });
    await step("dark calendar keeps dates and actions readable", async () => {
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(
        page.getByRole("button", { name: "Edit event Paging 54", exact: true }),
      ).toBeVisible();
    });
    await step("event removal explains that its conversation will remain", async () => {
      await page
        .getByRole("searchbox", { name: "Search events", exact: true })
        .fill("Agent reviewed meeting");
      await page.getByRole("searchbox", { name: "Search events", exact: true }).press("Enter");
      await expect(
        page.getByRole("button", { name: "Remove event Agent reviewed meeting", exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Remove event Agent reviewed meeting", exact: true })
        .click();
      await expect(
        page.getByRole("dialog", { name: "Remove Agent reviewed meeting?", exact: true }),
      ).toBeVisible();
    });
    await step("confirmed removal keeps its email and clears the linked event", async () => {
      await page.getByRole("button", { name: "Keep event", exact: true }).click();
      await page
        .getByRole("button", { name: "Remove event Agent reviewed meeting", exact: true })
        .click();
      await page.getByRole("button", { name: "Remove event", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Edit event Agent reviewed meeting", exact: true }),
      ).toHaveCount(0);
      await nav("Inbox");
      await page.getByRole("button", { name: "Read A little space to think" }).click();
      await expect(
        page.getByRole("heading", { name: "A little space to think", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: /Agent reviewed meeting/ })).toHaveCount(0);
    });
    await step("calendar consent separates creation from editing and removal", async () => {
      const scopes = "calendar:write calendar:manage";
      const clientId = await registerOAuthClient(baseUrl, "Calendar assistant", scopes);
      await page.goto(oauthAuthorization(baseUrl, clientId, scopes).url);
      await expect(
        page.getByRole("heading", { name: "Connect to ReSynapse Mail", exact: true }),
      ).toBeVisible();
      // A self-registered name is marked unverified; the registered return host is shown.
      await expect(page.getByText("Unverified", { exact: true })).toBeVisible();
      await expect(page.getByText("client.example.test", { exact: true })).toBeVisible();
      await expect(page.getByText("Create calendar events", { exact: true })).toBeVisible();
      await expect(
        page.getByText("Edit and remove calendar events", { exact: true }),
      ).toBeVisible();
      // The decision sits below the client's identity; on a phone it is one scroll away.
      const allow = page.getByRole("button", { name: "Allow access", exact: true });
      await allow.scrollIntoViewIfNeeded();
      await expect(allow).toBeInViewport();
    });
    note(
      "Calendar tool handlers run through a compatible test bridge against owned APIs. Paging fixtures simulate four independent local edge clients under the real rate limiter. Consent labels are reviewed without approving a grant; the OAuth round trip needs separate evidence. This is not native-client compatibility evidence; no invitations or external messages are sent.",
    );
  },
});
