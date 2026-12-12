import { expect } from "@playwright/test";
import { defineFlow } from "../lib/flow.ts";
import { showWeekOf } from "../lib/show-week.ts";

export default defineFlow({
  name: "calendar-invitations",
  description:
    "An invitation in mail shows its event; Accept saves it with a one-click meeting link and sends the reply from the invited address; the organizer's cancellation is applied only on request. The person then invites a guest to their own event and the invitation leaves with an invite.ics.",
  async run({ page, step, uniqueEmail, mailbox, note }) {
    const email = uniqueEmail("invitations");
    const nav = async (name: string) => {
      const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
      if (await toggle.isVisible()) await toggle.click();
      await page.getByRole("button", { name, exact: true }).first().click();
    };
    let mailboxId = "",
      start = "";
    const deliver = async (method: "request" | "cancel") => {
      const response = await page.request.post("/api/dev/calendar-invitation", {
        data: { mailboxId, method },
      });
      expect(response.status()).toBe(200);
      // The first delivery returns the routed fixture mailbox that was invited.
      ({ mailboxId, start } = (await response.json()) as { mailboxId: string; start: string });
    };
    const card = page.getByRole("region", { name: "Invitation", exact: true });
    await step("an invitation in mail shows the event and the sender check", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Invitation Tester");
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      const boxes = (await (await page.request.get("/api/mailboxes")).json()) as {
        mailboxes: { id: string }[];
      };
      mailboxId = boxes.mailboxes[0]!.id;
      await deliver("request");
      await page.reload();
      await page.getByRole("button", { name: /^Read Invitation: Roadmap review/ }).click();
      await expect(card).toBeVisible();
      await expect(card).toContainText("Roadmap review");
      await expect(card).toContainText("Studio 4");
      await expect(card).toContainText("Organizer: Ada Remote");
      // The fixture is a verified message from the organizer it names.
      await expect(card.getByText("The sender could not be verified.")).toHaveCount(0);
      for (const name of ["Accept", "Maybe", "Decline"])
        await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
    });
    await step("Accept saves the event and sends the reply with invite.ics", async () => {
      await card.getByRole("button", { name: "Accept", exact: true }).click();
      await expect(card.getByRole("status")).toContainText(
        "Accepted; in your calendar. Reply sent to the organizer.",
        { timeout: 20_000 },
      );
      await expect(card.getByRole("button", { name: "Accept", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      const reply = await mailbox("ada@remote.example.test", undefined, { requireLink: false });
      expect(reply.subject).toBe("Accepted: Roadmap review");
      const captured = (await (
        await page.request.get("/api/dev/mailbox?to=ada%40remote.example.test")
      ).json()) as { messages: { attachments: { filename: string; type: string }[] }[] };
      expect(captured.messages[0]!.attachments).toEqual([
        expect.objectContaining({ filename: "invite.ics", type: "text/calendar" }),
      ]);
      // Accepting again tells the organizer nothing new: no second reply leaves.
      await card.getByRole("button", { name: "Accept", exact: true }).click();
      await expect(card.getByRole("status")).toContainText(
        "Accepted; in your calendar. Your answer did not change; no reply was sent.",
        { timeout: 20_000 },
      );
      const sent = (await (
        await page.request.get("/api/dev/mailbox?to=ada%40remote.example.test")
      ).json()) as { messages: unknown[] };
      expect(sent.messages).toHaveLength(1);
      await nav("Calendar");
      await showWeekOf(page, start);
      await expect(
        page.getByRole("button", { name: "Edit event Roadmap review", exact: true }),
      ).toBeVisible();
      // The meeting link in the invitation's location stays one click away.
      const join = page.getByRole("link", { name: "Join meeting", exact: true });
      await expect(join).toHaveAttribute("href", "https://meet.google.com/abc-defg-hij");
      await page.getByRole("button", { name: "Edit event Roadmap review", exact: true }).click();
      const editor = page.getByRole("dialog", { name: "Edit event", exact: true });
      await expect(editor.getByLabel("Location", { exact: true })).toHaveValue(
        "Studio 4 or https://meet.google.com/abc-defg-hij",
      );
      await expect(editor.getByRole("link", { name: "Join meeting", exact: true })).toBeVisible();
      await editor.getByRole("button", { name: "Close dialog", exact: true }).click();
      await page.getByRole("button", { name: "Guests of Roadmap review", exact: true }).click();
      const guests = page.getByRole("dialog", { name: "Guests: Roadmap review", exact: true });
      await expect(guests).toContainText("Organized by Ada Remote. You: accepted.");
      await expect(guests.getByRole("button", { name: "Send invitations" })).toHaveCount(0);
      await guests.getByRole("button", { name: "Close", exact: true }).click();
    });
    await step("a cancellation changes the calendar only when asked", async () => {
      await deliver("cancel");
      await page.goto("/app");
      await page.waitForSelector("#mail-navigation", { state: "attached" });
      await page.getByRole("button", { name: /^Read Cancelled: Roadmap review/ }).click();
      await expect(card).toContainText("The organizer cancelled this event.");
      await card.getByRole("button", { name: "Mark as cancelled", exact: true }).click();
      await expect(card.getByRole("status")).toContainText("Marked as cancelled.");
      await nav("Calendar");
      await showWeekOf(page, start);
      await expect(page.getByText("Cancelled by the organizer")).toBeVisible();
    });
    await step("the person invites a guest to their own event", async () => {
      await page.getByRole("button", { name: "New event", exact: true }).click();
      const form = page.getByRole("dialog", { name: "Create event", exact: true });
      await form.getByLabel("Event title", { exact: true }).fill("Planning with Bo");
      const starts = await form.getByLabel("Starts", { exact: true }).inputValue();
      await form.getByRole("button", { name: "Create event", exact: true }).click();
      await expect(form).toHaveCount(0);
      await showWeekOf(page, starts);
      await page.getByRole("button", { name: "Guests of Planning with Bo", exact: true }).click();
      const guests = page.getByRole("dialog", { name: "Guests: Planning with Bo", exact: true });
      await expect(guests).toContainText("No guests yet.");
      await guests.getByLabel("Add a guest", { exact: true }).fill("bo@guest.example.test");
      await guests.getByRole("button", { name: "Add", exact: true }).click();
      await expect(guests).toContainText("bo@guest.example.test");
      await expect(guests).toContainText("No answer yet");
      await guests.getByRole("button", { name: "Send invitations", exact: true }).click();
      await expect(guests.getByRole("status")).toContainText("Invitations sent.", {
        timeout: 20_000,
      });
      await expect(guests.getByRole("button", { name: "Send update", exact: true })).toBeVisible();
      const invitation = await mailbox("bo@guest.example.test", undefined, { requireLink: false });
      expect(invitation.subject).toBe("Invitation: Planning with Bo");
      note(`Invitation text starts: ${invitation.text.split("\n")[0]}`);
      await guests.getByRole("button", { name: "Close", exact: true }).click();
    });
  },
});
