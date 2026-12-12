import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  createInvitationPreview,
  createRoutingPreview,
  listDevMailbox,
  runDueReminders,
} from "../../core/contracts/dev.ts";
import { receiveInbound } from "../inbound.ts";
import { resolveMailRecipient } from "../mail-routing.ts";
import { dispatchDueReminders } from "../calendar-reminders.ts";
import { requireSession, requireMembership, requireAdmin } from "../middleware/session.ts";
import { domain, domainClaim, mailbox } from "../db/schema/index.ts";
import { eq } from "drizzle-orm";
import { devMailbox } from "../email/senders.ts";
import type { AppEnv } from "../env.ts";
import { handle } from "./handle.ts";

// Anonymous on purpose, and only in development with the dev mailbox: it
// shows sign-in and reset links, which is what local testing needs. Every
// other environment answers 404 as if the route did not exist.
export function devRoutes(app: Hono<AppEnv>) {
  handle(app, createRoutingPreview, requireSession, requireMembership, requireAdmin, async (c) => {
    if (c.env.APP_ENV !== "development" || c.var.email.provider !== "dev-mailbox")
      throw new HTTPException(404, { message: "Not found." });
    const organizationId = c.var.membership.organizationId;
    const [inbox] = await c.var.db
      .select()
      .from(mailbox)
      .where(eq(mailbox.organizationId, organizationId))
      .limit(1);
    if (!inbox) throw new HTTPException(409, { message: "Create a preview mailbox first." });
    const domainId = crypto.randomUUID(),
      name = `${domainId}.routing.example.test`;
    await c.var.db.batch([
      c.var.db.insert(domain).values({
        id: domainId,
        organizationId,
        name,
        token: crypto.randomUUID(),
        state: "active",
        createdAt: new Date().toISOString(),
      }),
      c.var.db.insert(domainClaim).values({ name, domainId }),
    ]);
    return { domainId, name, mailboxId: inbox.id, fixture: true as const };
  });
  handle(app, listDevMailbox, async (c, { query }) => {
    if (c.env.APP_ENV !== "development" || c.var.email.provider !== "dev-mailbox") {
      throw new HTTPException(404, { message: "Not found." });
    }
    return { messages: await devMailbox(c.env, c.env.DB).list(query.to) };
  });
  handle(app, createInvitationPreview, requireSession, requireMembership, async (c, { body }) => {
    // A labeled synthetic rehearsal, never an arbitrary-mail or provider switch.
    if (c.env.APP_ENV !== "development" || c.var.email.provider !== "dev-mailbox")
      throw new HTTPException(404, { message: "Not found." });
    const [box] = await c.var.db
      .select()
      .from(mailbox)
      .where(eq(mailbox.id, body.mailboxId))
      .limit(1);
    if (!box || box.organizationId !== c.var.membership.organizationId)
      throw new HTTPException(404, { message: "Mailbox not found." });
    let invited = { id: box.id, address: box.address };
    if (!(await resolveMailRecipient(c.var.db, box.address))) {
      // Local default addresses are on no routed domain: use a reserved fixture one.
      const domainId = crypto.randomUUID(),
        name = `${domainId}.invite.example.test`;
      invited = { id: crypto.randomUUID(), address: `invited@${name}` };
      await c.var.db.batch([
        c.var.db.insert(domain).values({
          id: domainId,
          organizationId: box.organizationId,
          name,
          token: crypto.randomUUID(),
          state: "active",
          createdAt: new Date().toISOString(),
        }),
        c.var.db.insert(domainClaim).values({ name, domainId }),
        c.var.db.insert(mailbox).values({
          id: invited.id,
          organizationId: box.organizationId,
          address: invited.address,
          name: "Invited fixture",
        }),
      ]);
    }
    const from = "ada@remote.example.test",
      boundary = `fixture-${crypto.randomUUID()}`,
      cancel = body.method === "cancel",
      // Tomorrow 10:00–11:00 UTC, so the event is always ahead.
      date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      day = date.replaceAll("-", "");
    const raw = new TextEncoder().encode(
      [
        // Cloudflare's own results and receiving hop, as real verified mail carries them.
        "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=remote.example.test; dkim=pass header.d=remote.example.test; dmarc=pass header.from=remote.example.test",
        "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000",
        `From: Ada Remote <${from}>`,
        `To: ${invited.address}`,
        `Subject: ${cancel ? "Cancelled" : "Invitation"}: Roadmap review`,
        `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
        "MIME-Version: 1.0",
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        cancel ? "The roadmap review is cancelled." : "You are invited to the roadmap review.",
        `--${boundary}`,
        `Content-Type: text/calendar; charset=utf-8; method=${cancel ? "CANCEL" : "REQUEST"}; name="invite.ics"`,
        'Content-Disposition: attachment; filename="invite.ics"',
        "",
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//senlo//dev fixture//EN",
        `METHOD:${cancel ? "CANCEL" : "REQUEST"}`,
        "BEGIN:VEVENT",
        `UID:fixture-${invited.id}@remote.example.test`,
        `SEQUENCE:${cancel ? 1 : 0}`,
        `DTSTAMP:${day}T000000Z`,
        `DTSTART:${day}T100000Z`,
        `DTEND:${day}T110000Z`,
        "SUMMARY:Roadmap review",
        "LOCATION:Studio 4 or https://meet.google.com/abc-defg-hij",
        ...(cancel ? ["STATUS:CANCELLED"] : []),
        `ORGANIZER;CN=Ada Remote:mailto:${from}`,
        `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${invited.address}`,
        "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@remote.example.test",
        "END:VEVENT",
        "END:VCALENDAR",
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    );
    const work: Promise<unknown>[] = [];
    let rejected = "";
    const receipt = await receiveInbound(
      {
        from,
        to: invited.address,
        rawSize: raw.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(raw);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject(reason) {
          rejected = reason;
        },
        forward: async () => ({ messageId: "unused-fixture" }),
        reply: async () => ({ messageId: "unused-fixture" }),
      },
      c.env,
      { waitUntil: (promise) => void work.push(promise) },
      { dispatchForwarding: false, inline: true },
    );
    if (!receipt?.mailId)
      throw new HTTPException(409, {
        message: `The local rehearsal could not be delivered. ${rejected}`.trim(),
      });
    await Promise.all(work);
    return {
      fixture: true as const,
      mailId: receipt.mailId,
      mailboxId: invited.id,
      address: invited.address,
      start: `${date}T10:00:00Z`,
    };
  });
  handle(app, runDueReminders, requireSession, async (c) => {
    if (c.env.APP_ENV !== "development" || c.var.email.provider !== "dev-mailbox")
      throw new HTTPException(404, { message: "Not found." });
    return dispatchDueReminders(c.env, {
      log: c.var.log,
      sender: c.var.email,
      appUrl: new URL(c.req.url).origin,
    });
  });
}
