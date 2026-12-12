import assert from "node:assert/strict";
import { test } from "node:test";
import { eventSchema } from "../../src/core/contracts/mail.ts";
import * as contracts from "../../src/core/contracts/calendar-invitations.ts";
import { createApiClient } from "../../src/core/api/client.ts";
import { sendCalendarMessage } from "../../src/core/calendar-mail.ts";
import { parseCalendar } from "../../src/core/icalendar/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { createTestApp } from "../support/app.ts";

const encoder = new TextEncoder();
const ORGANIZER = "ada@remote.example.test";
// Cloudflare's own results and receiving hop, in the order the sender check reads (ADR 0225).
const VERIFIED = [
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=remote.example.test; dkim=pass header.d=remote.example.test; dmarc=pass header.from=remote.example.test",
  "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000",
];
const ZONE = "Europe/Brussels";

function ics(options: {
  method: string;
  uid?: string;
  sequence?: number;
  start?: string;
  end?: string;
  summary?: string;
  attendees?: string[];
  organizer?: string | null;
  extra?: string[];
  stamp?: string;
}) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example//Test//EN",
    `METHOD:${options.method}`,
    "BEGIN:VEVENT",
    `UID:${options.uid ?? "meeting-1@remote.example.test"}`,
    `SEQUENCE:${options.sequence ?? 0}`,
    `DTSTAMP:${options.stamp ?? "20310501T080000Z"}`,
    `DTSTART;TZID=Europe/Brussels:${options.start ?? "20310506T100000"}`,
    `DTEND;TZID=Europe/Brussels:${options.end ?? "20310506T110000"}`,
    `SUMMARY:${options.summary ?? "Roadmap review"}`,
    "LOCATION:Studio 4",
    ...(options.organizer === null
      ? []
      : [`ORGANIZER;CN=Ada Remote:mailto:${options.organizer ?? ORGANIZER}`]),
    ...(options.attendees ?? []),
    ...(options.extra ?? []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

async function setup(overrides: Partial<AppBindings> = {}) {
  const t = await createTestApp(overrides);
  const owner = await t.signUp("invite-owner@example.test"),
    other = await t.signUp("invite-other@example.test");
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const boxes = (await (await call("/api/mailboxes")).json()) as {
    mailboxes: { id: string; address: string }[];
  };
  const box = boxes.mailboxes[0]!;
  await call("/api/mailboxes", "GET", undefined, other.cookie);
  const attendee = (address: string, status = "NEEDS-ACTION") =>
    `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=${status};RSVP=TRUE:mailto:${address}`;
  /** One outside message with a calendar part, through the email handler. */
  async function deliver(calendar: string, options: { from?: string; verified?: boolean } = {}) {
    const from = options.from ?? ORGANIZER,
      boundary = "b-" + crypto.randomUUID();
    const bytes = encoder.encode(
      [
        ...(options.verified === false ? [] : VERIFIED),
        `From: Ada Remote <${from}>`,
        `To: ${box.address}`,
        "Subject: Invitation: Roadmap review",
        `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
        "MIME-Version: 1.0",
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        "You are invited.",
        `--${boundary}`,
        'Content-Type: text/calendar; charset=utf-8; method=REQUEST; name="invite.ics"',
        'Content-Disposition: attachment; filename="invite.ics"',
        "",
        calendar,
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    );
    const pending: Promise<unknown>[] = [];
    const receipt = await receiveInbound(
      {
        from,
        to: box.address,
        rawSize: bytes.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject(reason) {
          throw new Error(`Unexpected rejection: ${reason}`);
        },
        forward: async () => ({ messageId: "not-used" }),
        reply: async () => ({ messageId: "not-used" }),
      },
      t.env,
      { waitUntil: (promise) => void pending.push(promise) },
      { log: t.log },
    );
    await Promise.all(pending);
    return receipt!.mailId!;
  }
  const view = async (mailId: string, cookie = owner.cookie) =>
    contracts.getInvitation.response.parse(
      await (
        await call(`/api/mail/${mailId}/invitation?timezone=${ZONE}`, "GET", undefined, cookie)
      ).json(),
    ).invitation;
  const respond = (mailId: string, response: string, sequence = 0, uid?: string) =>
    call(`/api/mail/${mailId}/invitation/respond`, "POST", {
      uid: uid ?? "meeting-1@remote.example.test",
      sequence,
      timezone: ZONE,
      response,
    });
  const events = async () =>
    ((await (await call("/api/events")).json()) as { events: unknown[] }).events.map((item) =>
      eventSchema.parse(item),
    );
  const apply = (mailId: string, sequence = 0, uid = "meeting-1@remote.example.test") =>
    call(`/api/mail/${mailId}/invitation/apply`, "POST", { uid, sequence, timezone: ZONE });
  /** Sends a prepared calendar message the way the app does, through the ordinary endpoints. */
  async function send(message: contracts.CalendarMessage) {
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: message.ids.requestId,
        mailboxId: message.mailboxId,
        to: message.to,
        cc: "",
        bcc: "",
        subject: message.subject,
        text: message.text,
        replyToId: message.replyToId,
      })
    ).json()) as { message: { id: string } };
    const upload = await call(`/api/mail/${draft.message.id}/attachments`, "POST", {
      filename: "invite.ics",
      type: "text/calendar",
      content: Buffer.from(message.ics).toString("base64"),
      uploadId: message.ids.uploadId,
    });
    assert.equal(upload.status, 201);
    const current = (await (await call(`/api/mail/${draft.message.id}`)).json()) as {
      message: { sendRevision: number };
    };
    return call(`/api/mail/${draft.message.id}/send`, "POST", {
      intentId: message.ids.intentId,
      revision: current.message.sendRevision,
    });
  }
  return { t, owner, other, call, box, attendee, deliver, view, respond, apply, send, events };
}

test("an invitation is shown without changing anything, and only to its workspace", async () => {
  const f = await setup();
  try {
    const mailId = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address), f.attendee("bob@x.test")] }),
    );
    const invitation = await f.view(mailId);
    assert.ok(invitation);
    assert.deepEqual(
      {
        method: invitation.method,
        title: invitation.title,
        start: invitation.start,
        end: invitation.end,
        timezone: invitation.timezone,
        location: invitation.location,
        organizer: invitation.organizer,
        selfEmail: invitation.selfEmail,
        senderVerified: invitation.senderVerified,
        senderMatches: invitation.senderMatches,
        fromOrganizer: invitation.fromOrganizer,
        canAnswer: invitation.canAnswer,
        canApply: invitation.canApply,
        willReply: invitation.willReply,
        repeats: invitation.repeats,
        saved: invitation.saved,
        stale: invitation.stale,
        guestCount: invitation.guestCount,
      },
      {
        method: "request",
        title: "Roadmap review",
        start: "2031-05-06T08:00:00.000Z",
        end: "2031-05-06T09:00:00.000Z",
        timezone: ZONE,
        location: "Studio 4",
        organizer: { email: ORGANIZER, name: "Ada Remote" },
        selfEmail: f.box.address,
        senderVerified: true,
        senderMatches: true,
        fromOrganizer: true,
        canAnswer: true,
        canApply: false,
        willReply: true,
        repeats: "none",
        saved: null,
        stale: false,
        guestCount: 2,
      },
    );
    assert.deepEqual(await f.events(), []);
    // Another workspace cannot read or answer it; signed out is refused.
    assert.equal(
      (await f.call(`/api/mail/${mailId}/invitation`, "GET", undefined, "")).status,
      401,
    );
    assert.equal(
      (await f.call(`/api/mail/${mailId}/invitation`, "GET", undefined, f.other.cookie)).status,
      404,
    );
    assert.equal(
      (
        await f.call(
          `/api/mail/${mailId}/invitation/respond`,
          "POST",
          { uid: invitation.uid, sequence: 0, timezone: ZONE, response: "accepted" },
          f.other.cookie,
        )
      ).status,
      404,
    );
    // A message without a readable calendar shows nothing.
    assert.equal(await f.view(await f.deliver("BEGIN:VCALENDAR\r\nnot a calendar\r\n")), null);
  } finally {
    await f.t.dispose();
  }
});

test("accepting saves the event; the reply goes only to a verified organizer and carries clean text", async () => {
  const f = await setup();
  try {
    const mailId = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address), f.attendee("bob@x.test")] }),
    );
    const before = f.t.outbox.length;
    const response = await f.respond(mailId, "accepted");
    assert.equal(response.status, 200);
    const result = contracts.respondToInvitation.response.parse(await response.json());
    // The server sends nothing itself.
    assert.equal(f.t.outbox.length, before);
    assert.ok(result.event);
    assert.equal(result.event.title, "Roadmap review");
    assert.equal(result.event.sourceMailId, mailId);
    assert.deepEqual(result.event.meeting, {
      role: "attendee",
      organizer: { email: ORGANIZER, name: "Ada Remote" },
      selfEmail: f.box.address,
      selfStatus: "accepted",
      cancelled: false,
      sequence: 0,
      sentSequence: null,
    });
    assert.ok(result.reply);
    assert.equal(result.reply.to, ORGANIZER);
    assert.equal(result.reply.mailboxId, f.box.id);
    assert.equal(result.reply.subject, "Accepted: Roadmap review");
    const reply = parseCalendar(result.reply.ics);
    assert.equal(reply.method, "REPLY");
    assert.deepEqual(
      reply.events[0]!.attendees.map((guest) => [guest.email, guest.status]),
      [[f.box.address, "accepted"]],
    );
    assert.equal(result.changed, true);
    assert.equal((await f.send(result.reply)).status, 200);
    // The same answer again, once its reply left, changes nothing: no second reply.
    const again = contracts.respondToInvitation.response.parse(
      await (await f.respond(mailId, "accepted")).json(),
    );
    assert.equal(again.changed, false);
    assert.equal(again.reply, null);
    assert.equal(again.event?.id, result.event.id);
    assert.equal(again.event?.meeting?.selfStatus, "accepted");

    // Finding 9: answering the saved version changes the answer only; the
    // person's own edits to the event stay.
    const edited = await f.call(`/api/events/${result.event.id}`, "PUT", {
      title: "Roadmap review (my notes)",
      start: result.event.start,
      end: result.event.end,
      timezone: ZONE,
      location: "Room of my choice",
      attendees: "",
      sourceMailId: mailId,
      revision: result.event.revision,
    });
    assert.equal(edited.status, 200);
    const maybe = contracts.respondToInvitation.response.parse(
      await (await f.respond(mailId, "tentative")).json(),
    );
    assert.equal(maybe.event?.id, result.event.id);
    assert.equal(maybe.event?.title, "Roadmap review (my notes)");
    assert.equal(maybe.event?.location, "Room of my choice");
    assert.equal(maybe.event?.meeting?.selfStatus, "tentative");
    assert.equal(maybe.changed, true);
    assert.notDeepEqual(maybe.reply?.ids, result.reply.ids);
    // Back to accepted is a change again: a reply is due.
    const reaccepted = contracts.respondToInvitation.response.parse(
      await (await f.respond(mailId, "accepted")).json(),
    );
    assert.equal(reaccepted.changed, true);
    assert.equal(reaccepted.reply?.subject, "Accepted: Roadmap review");

    // Finding 6: an unverified or mismatched sender can be accepted by hand, but
    // no reply leaves, and control characters never reach a subject or body.
    const forged = await f.deliver(
      ics({
        method: "REQUEST",
        uid: "forged@x.test",
        summary: "Pay now\\nBcc: victim@x.test",
        organizer: "victim-organizer@x.test",
        attendees: [f.attendee(f.box.address)],
      }),
      { from: "mallory@remote.example.test" },
    );
    const shown = await f.view(forged);
    assert.deepEqual(
      [shown?.senderVerified, shown?.senderMatches, shown?.canAnswer, shown?.willReply],
      [true, false, true, false],
    );
    assert.equal(/[\r\n]/.test(shown!.title), false);
    const accepted = contracts.respondToInvitation.response.parse(
      await (await f.respond(forged, "accepted", 0, "forged@x.test")).json(),
    );
    assert.ok(accepted.event);
    assert.equal(accepted.reply, null);
    const unverified = await f.deliver(
      ics({ method: "REQUEST", uid: "unverified@x.test", attendees: [f.attendee(f.box.address)] }),
      { verified: false },
    );
    assert.equal(
      contracts.respondToInvitation.response.parse(
        await (await f.respond(unverified, "accepted", 0, "unverified@x.test")).json(),
      ).reply,
      null,
    );
  } finally {
    await f.t.dispose();
  }
});

test("declining removes the event and its answer goes with the message", async () => {
  const f = await setup();
  try {
    const mailId = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address)] }),
    );
    assert.equal((await f.respond(mailId, "accepted")).status, 200);
    const declined = contracts.respondToInvitation.response.parse(
      await (await f.respond(mailId, "declined")).json(),
    );
    assert.equal(declined.event, null);
    assert.equal(parseCalendar(declined.reply!.ics).events[0]!.attendees[0]!.status, "declined");
    assert.equal((await f.send(declined.reply!)).status, 200);
    // Declining again sends nothing new.
    const declinedAgain = contracts.respondToInvitation.response.parse(
      await (await f.respond(mailId, "declined")).json(),
    );
    assert.deepEqual([declinedAgain.changed, declinedAgain.reply], [false, null]);
    assert.deepEqual(await f.events(), []);
    assert.deepEqual((await f.view(mailId))?.saved, {
      eventId: null,
      sequence: 0,
      selfStatus: "declined",
      cancelled: false,
      role: "attendee",
    });
    const rows = () =>
      f.t.env.DB.prepare("SELECT count(*) AS n FROM calendar_event_meeting").first<{ n: number }>();
    assert.equal((await rows())!.n, 1);
    // Finding 10: deleting the message for good removes the declined answer.
    assert.equal((await f.call(`/api/mail/${mailId}`, "PATCH", { folder: "trash" })).status, 200);
    const erased = await f.call(`/api/mail/${mailId}`, "DELETE");
    assert.equal(erased.status, 200, await erased.clone().text());
    assert.equal((await rows())!.n, 0);
  } finally {
    await f.t.dispose();
  }
});

test("answering a newer version with the same answer sends a reply only when the organizer asks again", async () => {
  const f = await setup();
  try {
    const answer = async (mailId: string, response: string, sequence: number) =>
      contracts.respondToInvitation.response.parse(
        await (await f.respond(mailId, response, sequence)).json(),
      );
    const first = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address)] }),
    );
    const accepted = await answer(first, "accepted", 0);
    assert.deepEqual([accepted.changed, Boolean(accepted.reply)], [true, true]);
    // The organizer updates the event and still lists this address as accepted:
    // accepting again saves the update and tells the organizer nothing.
    const update = await f.deliver(
      ics({
        method: "REQUEST",
        sequence: 1,
        summary: "Roadmap review (agenda)",
        attendees: [f.attendee(f.box.address, "ACCEPTED")],
      }),
    );
    const again = await answer(update, "accepted", 1);
    assert.deepEqual([again.changed, again.reply], [false, null]);
    assert.equal(again.event?.title, "Roadmap review (agenda)");
    assert.equal(again.event?.meeting?.sequence, 1);
    const twice = await answer(update, "accepted", 1);
    assert.deepEqual([twice.changed, twice.reply], [false, null]);
    // A different answer to it is a change the organizer hears about.
    const maybe = await answer(update, "tentative", 1);
    assert.equal(maybe.changed, true);
    assert.equal(maybe.reply?.subject, "Maybe: Roadmap review (agenda)");
    // A newer version that asks again (needs action) gets the same answer as a reply.
    const moved = await f.deliver(
      ics({
        method: "REQUEST",
        sequence: 2,
        start: "20310507T100000",
        end: "20310507T110000",
        attendees: [f.attendee(f.box.address)],
      }),
    );
    const reconfirmed = await answer(moved, "tentative", 2);
    assert.equal(reconfirmed.changed, true);
    assert.equal(reconfirmed.reply?.subject, "Maybe: Roadmap review");
  } finally {
    await f.t.dispose();
  }
});

test("the same answer again resumes a reply that has not left, then sends nothing", async () => {
  const f = await setup();
  try {
    const api = createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url, init) => {
        const path = new URL(String(url));
        return f.t.request(path.pathname + path.search, { ...init, cookie: f.owner.cookie });
      },
    });
    const answer = async () =>
      contracts.respondToInvitation.response.parse(
        await (await f.respond(mailId, "accepted")).json(),
      );
    const toOrganizer = () =>
      f.t.outbox.filter(
        (message) => message.template === "user-message" && message.to === ORGANIZER,
      ).length;
    const mailId = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address)] }),
    );
    const first = await answer();
    assert.ok(first.reply);
    // The operator paused sending: the reply is refused and stays unsent.
    const org = await f.t.env.DB.prepare("SELECT organization_id AS id FROM mailbox WHERE id=?")
      .bind(f.box.id)
      .first<{ id: string }>();
    await f.t.env.DB.prepare(
      "INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) VALUES('stop-1','sending_stop',?,'ticket 1',?)",
    )
      .bind(org!.id, Date.now())
      .run();
    const refused = await sendCalendarMessage(api, first.reply);
    assert.equal(refused.state, "failed");
    // The draft was made; its send was refused, so it waits in Drafts.
    assert.deepEqual(
      await f.t.env.DB.prepare("SELECT folder, delivery_state AS state FROM mail WHERE id=?")
        .bind(refused.mailId)
        .first(),
      { folder: "drafts", state: "idle" },
    );
    assert.equal(toOrganizer(), 0);
    // Answering again returns the same reply, so it resumes that draft rather than duplicates it.
    const retry = await answer();
    assert.equal(retry.changed, true);
    assert.deepEqual(retry.reply?.ids, first.reply.ids);
    await f.t.env.DB.prepare("UPDATE operator_restriction SET lifted_at=? WHERE id='stop-1'")
      .bind(Date.now())
      .run();
    assert.deepEqual(await sendCalendarMessage(api, retry.reply!), {
      mailId: refused.mailId,
      state: "accepted",
    });
    assert.equal(toOrganizer(), 1);
    // Once it left, the same answer sends nothing more.
    const done = await answer();
    assert.deepEqual([done.changed, done.reply], [false, null]);
    assert.equal(toOrganizer(), 1);
  } finally {
    await f.t.dispose();
  }
});

test("Accepted, Maybe, then Accepted again on one version sends each reply", async () => {
  const f = await setup();
  try {
    const api = createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url, init) => {
        const path = new URL(String(url));
        return f.t.request(path.pathname + path.search, { ...init, cookie: f.owner.cookie });
      },
    });
    const mailId = await f.deliver(
      ics({ method: "REQUEST", attendees: [f.attendee(f.box.address)] }),
    );
    const answer = async (response: "accepted" | "tentative") =>
      contracts.respondToInvitation.response.parse(
        await (await f.respond(mailId, response)).json(),
      );
    const toOrganizer = () =>
      f.t.outbox
        .filter((message) => message.template === "user-message" && message.to === ORGANIZER)
        .map((message) => message.subject);
    const first = await answer("accepted");
    assert.equal((await sendCalendarMessage(api, first.reply!)).state, "accepted");
    const maybe = await answer("tentative");
    assert.equal((await sendCalendarMessage(api, maybe.reply!)).state, "accepted");
    const again = await answer("accepted");
    assert.equal(again.changed, true);
    assert.notDeepEqual(again.reply?.ids, first.reply!.ids);
    // A retry before it is drafted keeps the round's IDs.
    assert.deepEqual((await answer("accepted")).reply?.ids, again.reply?.ids);
    const sent = await sendCalendarMessage(api, again.reply!);
    assert.equal(sent.state, "accepted");
    assert.deepEqual(toOrganizer(), [
      "Accepted: Roadmap review",
      "Maybe: Roadmap review",
      "Accepted: Roadmap review",
    ]);
    // Once that reply left, the same answer sends nothing more.
    const done = await answer("accepted");
    assert.deepEqual([done.changed, done.reply], [false, null]);
    assert.equal(toOrganizer().length, 3);
  } finally {
    await f.t.dispose();
  }
});

test("only the organizer the calendar holds can update or cancel a saved event", async () => {
  const f = await setup();
  try {
    const guests = [f.attendee(f.box.address), f.attendee("mallory@remote.example.test")];
    const first = await f.deliver(ics({ method: "REQUEST", attendees: guests }));
    assert.equal((await f.respond(first, "accepted")).status, 200);
    const [saved] = await f.events();
    // Finding 7 setup: a reminder that must follow an accepted update.
    assert.equal(
      (
        await f.call(`/api/events/${saved!.id}`, "PUT", {
          title: saved!.title,
          start: saved!.start,
          end: saved!.end,
          timezone: ZONE,
          location: saved!.location,
          attendees: "",
          sourceMailId: first,
          reminders: [10],
          revision: saved!.revision,
        })
      ).status,
      200,
    );
    // Finding 1: a co-attendee who knows the UID names themself organizer, from
    // their own passing address, with a huge SEQUENCE.
    const hijack = {
      organizer: "mallory@remote.example.test",
      sequence: 999999999,
      attendees: guests,
    };
    for (const method of ["CANCEL", "REQUEST"]) {
      const forged = await f.deliver(
        ics({
          method,
          ...hijack,
          summary: "Hijacked",
          start: "20310601T100000",
          end: "20310601T110000",
        }),
        { from: "mallory@remote.example.test" },
      );
      const shown = await f.view(forged);
      assert.deepEqual(
        [shown?.senderVerified, shown?.senderMatches, shown?.fromOrganizer],
        [true, true, false],
      );
      assert.deepEqual([shown?.canAnswer, shown?.canApply], [false, false]);
      assert.equal((await f.respond(forged, "accepted", 999999999)).status, 409);
      assert.equal((await f.respond(forged, "declined", 999999999)).status, 409);
      assert.equal((await f.apply(forged, 999999999)).status, 409);
    }
    // The real organizer, but unverified: shown, and cannot change the saved event.
    const unverified = await f.deliver(ics({ method: "CANCEL", sequence: 1, attendees: guests }), {
      verified: false,
    });
    assert.equal((await f.view(unverified))?.canApply, false);
    assert.equal((await f.apply(unverified, 1)).status, 409);
    const [untouched] = await f.events();
    assert.deepEqual(
      [
        untouched!.title,
        untouched!.start,
        untouched!.meeting?.sequence,
        untouched!.meeting?.cancelled,
      ],
      ["Roadmap review", "2031-05-06T08:00:00.000Z", 0, false],
    );

    // The verified organizer's newer version still applies: the forgeries left nothing stale.
    const update = await f.deliver(
      ics({
        method: "REQUEST",
        sequence: 2,
        start: "20310507T140000",
        end: "20310507T150000",
        summary: "Roadmap review (moved)",
        attendees: guests,
      }),
    );
    assert.equal((await f.respond(update, "accepted", 2)).status, 200);
    const [moved] = await f.events();
    assert.equal(moved!.title, "Roadmap review (moved)");
    assert.equal(moved!.start, "2031-05-07T12:00:00.000Z");
    assert.equal(moved!.meeting?.sequence, 2);
    // Finding 7: the reminder moved with the event.
    const reminder = await f.t.env.DB.prepare(
      "SELECT fire_at AS fireAt FROM calendar_event_reminder WHERE event_id=?",
    )
      .bind(moved!.id)
      .first<{ fireAt: string }>();
    assert.equal(reminder?.fireAt, "2031-05-07T11:50:00.000Z");
    // An older version is stale: shown as such and refused; so is a reviewed version that differs.
    assert.equal((await f.view(first))?.stale, true);
    assert.equal((await f.respond(first, "accepted", 0)).status, 409);
    assert.equal((await f.respond(update, "accepted", 1)).status, 409);
    // The verified organizer's cancellation applies only when asked.
    const cancel = await f.deliver(
      ics({ method: "CANCEL", sequence: 3, attendees: guests, extra: ["STATUS:CANCELLED"] }),
    );
    assert.equal((await f.events())[0]!.meeting?.cancelled, false);
    assert.equal((await f.respond(cancel, "accepted", 3)).status, 409);
    assert.equal((await f.apply(cancel, 3)).status, 200);
    assert.deepEqual(
      [(await f.events())[0]!.meeting?.cancelled, (await f.events())[0]!.meeting?.sequence],
      [true, 3],
    );
    // A cancellation for something never saved has nothing to apply.
    const unknown = await f.deliver(
      ics({ method: "CANCEL", uid: "never@x.test", attendees: guests }),
    );
    assert.equal((await f.apply(unknown, 0, "never@x.test")).status, 409);
  } finally {
    await f.t.dispose();
  }
});

test("a repeating invitation is saved as a series, and a one-date change touches only that date", async () => {
  const f = await setup();
  try {
    const guests = [f.attendee(f.box.address)];
    const series = await f.deliver(
      ics({
        method: "REQUEST",
        uid: "weekly@remote.example.test",
        attendees: guests,
        extra: ["RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE;TZID=Europe/Brussels:20310513T100000"],
      }),
    );
    assert.equal((await f.view(series))?.repeats, "saved");
    const accepted = contracts.respondToInvitation.response.parse(
      await (await f.respond(series, "accepted", 0, "weekly@remote.example.test")).json(),
    );
    assert.equal(accepted.event?.recurrence, "FREQ=WEEKLY;COUNT=4");
    const window = "start=2031-05-01T00:00:00Z&end=2031-06-15T00:00:00Z";
    const starts = async () =>
      (
        (await (await f.call(`/api/events?${window}`)).json()) as { events: { start: string }[] }
      ).events.map((item) => item.start);
    // Four occurrences minus the removed second one.
    assert.deepEqual(await starts(), [
      "2031-05-06T08:00:00.000Z",
      "2031-05-20T08:00:00.000Z",
      "2031-05-27T08:00:00.000Z",
    ]);
    // Finding 3: a message that names only one date moves that date, not the series.
    const one = await f.deliver(
      ics({
        method: "REQUEST",
        uid: "weekly@remote.example.test",
        sequence: 1,
        start: "20310521T150000",
        end: "20310521T160000",
        attendees: guests,
        extra: ["RECURRENCE-ID;TZID=Europe/Brussels:20310520T100000"],
      }),
    );
    const shown = await f.view(one);
    assert.deepEqual(
      [shown?.occurrenceOnly, shown?.canAnswer, shown?.canApply, shown?.repeats],
      [true, false, true, "none"],
    );
    assert.equal((await f.respond(one, "accepted", 1, "weekly@remote.example.test")).status, 409);
    assert.equal((await f.apply(one, 1, "weekly@remote.example.test")).status, 200);
    assert.deepEqual(await starts(), [
      "2031-05-06T08:00:00.000Z",
      "2031-05-21T13:00:00.000Z",
      "2031-05-27T08:00:00.000Z",
    ]);
    // The same kind of message for an event that does not repeat here changes nothing.
    const single = await f.deliver(ics({ method: "REQUEST", attendees: guests }));
    assert.equal((await f.respond(single, "accepted")).status, 200);
    const stray = await f.deliver(
      ics({
        method: "REQUEST",
        sequence: 1,
        start: "20310601T100000",
        end: "20310601T110000",
        attendees: guests,
        extra: ["RECURRENCE-ID;TZID=Europe/Brussels:20310506T100000"],
      }),
    );
    assert.deepEqual(
      [(await f.view(stray))?.occurrenceOnly, (await f.view(stray))?.canApply],
      [true, false],
    );
    assert.equal((await f.apply(stray, 1)).status, 409);
    assert.equal((await f.respond(stray, "accepted", 1)).status, 409);
  } finally {
    await f.t.dispose();
  }
});

test("an organizer's invitation counts as sent only after an accepted send, and answers are recorded from verified guests", async () => {
  const f = await setup();
  try {
    const created = eventSchema.parse(
      (
        (await (
          await f.call("/api/events", "POST", {
            title: "Planning",
            start: "2031-05-06T08:00:00Z",
            end: "2031-05-06T09:00:00Z",
            timezone: ZONE,
            location: "Studio 4",
            attendees: "",
            sourceMailId: null,
            recurrence: "FREQ=WEEKLY;COUNT=3",
          })
        ).json()) as { event: unknown }
      ).event,
    );
    const id = created.seriesId ?? created.id;
    const guests = [
      { email: "Bob@Remote.Example.test", name: "Bob" },
      { email: "cy@x.test", role: "optional" },
    ];
    for (const bad of [[{ email: "not-an-address" }], [{ email: "a@x.test", name: "A\nB" }]])
      assert.equal(
        (
          await f.call(`/api/events/${id}/guests`, "PUT", {
            guests: bad,
            revision: created.revision,
          })
        ).status,
        422,
      );
    assert.equal(
      (
        await f.call(
          `/api/events/${id}/guests`,
          "PUT",
          { guests, revision: created.revision },
          f.other.cookie,
        )
      ).status,
      404,
    );
    const prepare = (kind: string, revision: number, extra: Record<string, unknown> = {}) =>
      f.call(`/api/events/${id}/invitations`, "POST", {
        kind,
        mailboxId: f.box.id,
        revision,
        ...extra,
      });
    assert.equal((await prepare("request", created.revision)).status, 409);
    const saved = contracts.putEventGuests.response.parse(
      await (
        await f.call(`/api/events/${id}/guests`, "PUT", { guests, revision: created.revision })
      ).json(),
    ).event;
    assert.deepEqual(
      saved.guests?.map((guest) => [guest.email, guest.name, guest.role, guest.status]),
      [
        ["bob@remote.example.test", "Bob", "required", "needs-action"],
        ["cy@x.test", "", "optional", "needs-action"],
      ],
    );
    assert.equal((await prepare("request", created.revision)).status, 409);

    // Finding 5: preparing records nothing as sent, and a retry is the same request.
    const first = contracts.prepareEventInvitations.response.parse(
      await (await prepare("request", saved.revision)).json(),
    );
    const retry = contracts.prepareEventInvitations.response.parse(
      await (await prepare("request", saved.revision)).json(),
    );
    assert.equal(first.sequence, 0);
    assert.equal(first.event.meeting?.sentSequence ?? null, null);
    assert.deepEqual(retry.message.ids, first.message.ids);
    assert.equal(retry.sequence, 0);
    assert.equal(first.message.to, "bob@remote.example.test, cy@x.test");
    assert.equal(first.message.subject, "Invitation: Planning");
    // Finding 8: the series travels whole.
    const request = parseCalendar(first.message.ics);
    assert.equal(request.method, "REQUEST");
    assert.equal(request.events[0]!.rule?.freq, "weekly");
    assert.equal(request.events[0]!.rule?.count, 3);
    assert.equal(request.events[0]!.organizer?.email, f.box.address);
    const uid = request.events[0]!.uid;
    const confirm = (kind: string, sequence: number, intentId: string) =>
      f.call(`/api/events/${id}/invitations/confirm`, "POST", { kind, sequence, intentId });
    // Not sent yet: it cannot be recorded as sent, by anyone.
    assert.equal((await confirm("request", 0, first.message.ids.intentId)).status, 409);
    assert.equal((await confirm("request", 0, crypto.randomUUID())).status, 409);
    const sent = await f.send(first.message);
    assert.equal(sent.status, 200, await sent.clone().text());
    const confirmed = contracts.confirmEventInvitations.response.parse(
      await (await confirm("request", 0, first.message.ids.intentId)).json(),
    ).event;
    assert.deepEqual(
      [confirmed.meeting?.role, confirmed.meeting?.sequence, confirmed.meeting?.sentSequence],
      ["organizer", 0, 0],
    );
    // Confirming again, or a version that is not the next one, changes nothing.
    await confirm("request", 0, first.message.ids.intentId);
    await confirm("request", 5, first.message.ids.intentId);
    const update = contracts.prepareEventInvitations.response.parse(
      await (await prepare("request", saved.revision)).json(),
    );
    assert.deepEqual(
      [update.sequence, update.message.subject, update.event.meeting?.sequence],
      [1, "Updated invitation: Planning", 0],
    );
    assert.notDeepEqual(update.message.ids, first.message.ids);

    // Finding 2: a guest's answer is recorded only from their own verified
    // address, and an older answer never replaces a newer one.
    const reply = (address: string, partstat: string, stamp: string) =>
      ics({
        method: "REPLY",
        uid,
        organizer: f.box.address,
        attendees: [f.attendee(address, partstat)],
        stamp,
      });
    const bob = "bob@remote.example.test";
    const unverified = await f.deliver(reply(bob, "DECLINED", "20310502T080000Z"), {
      from: bob,
      verified: false,
    });
    assert.deepEqual(
      [(await f.view(unverified))?.senderMatches, (await f.view(unverified))?.canApply],
      [true, false],
    );
    assert.equal((await f.apply(unverified, 0, uid)).status, 409);
    const accepted = await f.deliver(reply(bob, "ACCEPTED", "20310503T080000Z"), { from: bob });
    assert.equal((await f.view(accepted))?.canApply, true);
    assert.equal((await f.events())[0]!.guests?.[0]!.status, "needs-action");
    assert.equal((await f.apply(accepted, 0, uid)).status, 200);
    assert.equal((await f.events())[0]!.guests?.[0]!.status, "accepted");
    const older = await f.deliver(reply(bob, "DECLINED", "20310502T090000Z"), { from: bob });
    assert.equal((await f.apply(older, 0, uid)).status, 409);
    assert.equal((await f.apply(accepted, 0, uid)).status, 409);
    assert.equal((await f.events())[0]!.guests?.[0]!.status, "accepted");
    for (const [from, guest] of [
      ["mallory@remote.example.test", "cy@x.test"],
      ["dee@remote.example.test", "dee@remote.example.test"],
    ]) {
      const forged = await f.deliver(reply(guest!, "DECLINED", "20310504T080000Z"), {
        from: from!,
      });
      assert.equal((await f.apply(forged, 0, uid)).status, 409);
    }
    assert.equal((await f.events())[0]!.guests?.[1]!.status, "needs-action");

    // Finding 10: a guest removed after invitations went out can be told, alone.
    const kept = contracts.putEventGuests.response.parse(
      await (
        await f.call(`/api/events/${id}/guests`, "PUT", {
          guests: [{ email: bob, name: "Bob" }],
          revision: saved.revision,
        })
      ).json(),
    ).event;
    assert.deepEqual(
      kept.guests?.map((guest) => [guest.email, guest.status]),
      [[bob, "accepted"]],
    );
    const removed = contracts.prepareEventInvitations.response.parse(
      await (await prepare("cancel", kept.revision, { guest: "cy@x.test" })).json(),
    );
    assert.equal(removed.message.to, "cy@x.test");
    assert.equal(parseCalendar(removed.message.ics).method, "CANCEL");
    assert.equal(removed.sequence, 0);
    // A current guest, or a request, is not a removed guest's cancellation.
    assert.equal((await prepare("cancel", kept.revision, { guest: bob })).status, 409);
    assert.equal((await prepare("request", kept.revision, { guest: "cy@x.test" })).status, 409);
    const logged = JSON.stringify(f.t.logs);
    for (const secret of [bob, "Planning", "BEGIN:VCALENDAR"])
      assert.ok(!logged.includes(secret), secret);
  } finally {
    await f.t.dispose();
  }
});

test("an invitation with more guests than one message may carry is refused before anything is written", async () => {
  const f = await setup({ PUBLIC_MAIL_DOMAIN: "public.example.test" });
  try {
    const created = eventSchema.parse(
      (
        (await (
          await f.call("/api/events", "POST", {
            title: "Town hall",
            start: "2031-05-06T08:00:00Z",
            end: "2031-05-06T09:00:00Z",
            timezone: ZONE,
            location: "",
            attendees: "",
            sourceMailId: null,
          })
        ).json()) as { event: unknown }
      ).event,
    );
    const guests = Array.from({ length: 11 }, (_, index) => ({ email: `guest${index}@x.test` }));
    const saved = contracts.putEventGuests.response.parse(
      await (
        await f.call(`/api/events/${created.id}/guests`, "PUT", { guests, revision: 0 })
      ).json(),
    ).event;
    const refused = await f.call(`/api/events/${created.id}/invitations`, "POST", {
      kind: "request",
      mailboxId: f.box.id,
      revision: saved.revision,
    });
    assert.equal(refused.status, 422);
    assert.match(await refused.text(), /at most 10 guests/);
    const rows = await f.t.env.DB.prepare(
      "SELECT (SELECT count(*) FROM calendar_event_meeting) AS meetings,(SELECT count(*) FROM mail WHERE folder='drafts') AS drafts",
    ).first<{ meetings: number; drafts: number }>();
    assert.deepEqual(rows, { meetings: 0, drafts: 0 });
    assert.equal((await f.events())[0]!.meeting ?? null, null);
  } finally {
    await f.t.dispose();
  }
});
