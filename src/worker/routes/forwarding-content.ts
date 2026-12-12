import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { downloadForwardDelivery } from "../../core/contracts/forward-delivery-content.ts";
import { createForwardingPreview } from "../../core/contracts/forwarding-dev.ts";
import { and, eq, inArray } from "drizzle-orm";
import {
  domain,
  domainClaim,
  mailbox,
  mailDomainRouting,
  forwardDelivery,
} from "../db/schema/index.ts";
import type { AppBindings, AppEnv } from "../env.ts";
import { ensureManualExtraction, processMailExtractions } from "../mail-extraction-jobs.ts";
import { sessionUser } from "../middleware/session.ts";
import {
  ownedForwardDelivery,
  processForwardDeliveries,
  reviewHeldForwardDelivery,
} from "../forward-delivery.ts";
import {
  createForwardTransport,
  forwardLoopMarker,
  forwardWireBytes,
  ForwardRefusal,
  type ForwardTransport,
} from "../forward-transport.ts";
import { ownedOriginal, originalBytes } from "../mail-transfer.ts";
import { receiveInbound } from "../inbound.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function forwardingContentRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership, requireAdmin] as const;
  handle(app, downloadForwardDelivery, ...guards, async (c, { params }) => {
    const orgId = c.var.membership.organizationId;
    const delivery = await ownedForwardDelivery(c.var.db, orgId, params.id);
    if (!delivery.mailId)
      throw new HTTPException(404, {
        message: "The retained source message is no longer available.",
      });
    const original = await ownedOriginal(c.env, orgId, delivery.mailId);
    c.header("Content-Disposition", 'attachment; filename="forwarded.eml"');
    return forwardWireBytes(c.env, await originalBytes(c.env, original), delivery);
  });
  handle(
    app,
    createForwardingPreview,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "forward-preview"),
    async (c, { body }) => {
      // A labeled synthetic rehearsal, never an arbitrary-mail or provider switch.
      if (c.env.APP_ENV !== "development" || c.var.email.provider !== "dev-mailbox")
        throw new HTTPException(404, { message: "Not found." });
      const orgId = c.var.membership.organizationId;
      const [box] = await c.var.db
        .select()
        .from(mailbox)
        .where(and(eq(mailbox.organizationId, orgId), eq(mailbox.id, body.mailboxId)))
        .limit(1);
      if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
      const fixtureId = crypto.randomUUID(),
        name = `${fixtureId}.forward.example.test`,
        recipient = body.direct ? box.address : `preview@${name}`,
        // A loop rehearsal returns a copy this workspace signed, as a real loop would.
        loopMarker =
          body.mode === "loop"
            ? await forwardLoopMarker(c.env, { id: fixtureId, organizationId: orgId })
            : null;
      await c.var.db.batch([
        c.var.db.insert(domain).values({
          id: fixtureId,
          organizationId: orgId,
          name,
          token: crypto.randomUUID(),
          state: "active",
          createdAt: new Date().toISOString(),
        }),
        c.var.db.insert(domainClaim).values({ name, domainId: fixtureId }),
        c.var.db.insert(mailDomainRouting).values({
          domainId: fixtureId,
          organizationId: orgId,
          catchAllMailboxId: box.id,
          revision: 1,
        }),
      ]);
      const detailsMode = body.details ?? (body.nextSteps ? "match" : undefined);
      const undatedTask = body.nextSteps === "undated-task";
      const taskIntent = undatedTask
        ? "Please Call supplier."
        : (body.nextSteps === "task-first" ? "Priority: " : "") +
          "Please review this outstanding task: Review contract by 2026-11-02 for RES-42.";
      const eventIntent =
        "Confirmed upcoming meeting: 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00, Europe/Brussels, in Brussels.";
      const detailBody = undatedTask
        ? `Task: Call supplier\n${taskIntent}`
        : "Task: Review contract\nProject: RES-42\nDue date: 2026-11-02\nMeeting: 2026-11-03T10:00:00+01:00 to 2026-11-03T11:00:00+01:00\nTime zone: Europe/Brussels\nLocation: Brussels" +
          (body.nextSteps
            ? body.nextSteps === "none"
              ? "\nThe task is completed and the meeting is cancelled. No action is needed."
              : `\n${taskIntent}\n${eventIntent}`
            : "");
      const syntheticFacts = !!body.invoice || !!detailsMode;
      const spamSubject =
        body.spam === "model"
          ? "Subject: Synthetic prize notice"
          : body.spam === "verified"
            ? "Subject: Verified sender rehearsal"
            : body.suggest === "existing"
              ? "Subject: Synthetic project question"
              : body.suggest === "new"
                ? "Subject: Synthetic weekly digest"
                : undefined;
      const raw = new TextEncoder().encode(
        [
          // Email Routing prepends this header on real arrivals (ADR 0165).
          ...(body.spam === "verified"
            ? [
                "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=sender@incoming.example.test; dkim=pass header.d=incoming.example.test; dmarc=pass header.from=incoming.example.test",
                // The result counts only above Cloudflare's own hop (ADR 0165).
                `Received: from mail.incoming.example.test by mx.cloudflare.net with ESMTPS; ${new Date().toUTCString()}`,
              ]
            : []),
          "From: Rehearsal sender <sender@incoming.example.test>",
          `To: ${recipient}`,
          spamSubject ??
            (detailsMode
              ? "Subject: Synthetic project rehearsal"
              : body.invoice
                ? "Subject: Synthetic invoice rehearsal"
                : "Subject: Forwarding rehearsal"),
          `Message-ID: <${fixtureId}@incoming.example.test>`,
          `Date: ${new Date().toUTCString()}`,
          ...(loopMarker ? [`X-Senlo-Forwarded: ${loopMarker}`] : []),
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="forward-fixture"',
          "",
          "--forward-fixture",
          ...(body.html
            ? ['Content-Type: multipart/alternative; boundary="forward-html"', "", "--forward-html"]
            : []),
          "Content-Type: text/plain; charset=utf-8",
          "",
          detailsMode
            ? detailsMode === "missing"
              ? "No project or date is stated."
              : detailBody
            : body.invoice === "match" || body.invoice === "low"
              ? "Synthetic invoice rehearsal. Total due: EUR 1250.00"
              : body.invoice === "missing"
                ? "Synthetic invoice rehearsal. No total is stated."
                : "Synthetic forwarding rehearsal. The source copy remains in your inbox.",
          ...(body.html
            ? [
                "--forward-html",
                "Content-Type: text/html; charset=utf-8",
                "",
                '<h1>Rehearsal artwork</h1><img src="https://images.example/rehearsal.svg" alt="Rehearsal artwork" width="560" height="180">',
                '<img src="https://images.example/open-pixel.gif" width="1" height="1" alt="">',
                "--forward-html--",
              ]
            : []),
          "--forward-fixture",
          "Content-Type: application/octet-stream",
          'Content-Disposition: attachment; filename="forward-proof.bin"',
          "Content-Transfer-Encoding: base64",
          "",
          "AAH+/wo=",
          "--forward-fixture--",
          "",
        ].join("\r\n"),
      );
      // This port exists only inside this development request for the new,
      // server-authored receipt. It cannot analyze other mail or contact AI.
      const fixtureEnv: AppBindings = syntheticFacts
        ? {
            ...c.env,
            AI: {
              async run(
                model: string,
                input: { state: unknown; fields?: Record<string, unknown> },
              ) {
                await c.env.securityDispatch?.();
                if (model !== "@cf/cloudflare/clairic") return { answers: {} };
                const text = String(input.state);
                const confidence = body.invoice === "low" ? 0.5 : 0.99;
                const literal = (value: string) => {
                  const start = text.indexOf(value);
                  if (start < 0) return { type: "text", value: null, confidence: 0.99, p_null: 1 };
                  return {
                    type: "text",
                    value,
                    span: [start, start + value.length],
                    confidence,
                    p_null: 0.001,
                  };
                };
                if (detailsMode && input.fields?.projectReference) {
                  const values = {
                    title: "Review contract",
                    projectReference: "RES-42",
                    dueDate: "2026-11-02",
                    startsAt: "2026-11-03T10:00:00+01:00",
                    endsAt: "2026-11-03T11:00:00+01:00",
                    timezone: "Europe/Brussels",
                    location: "Brussels",
                  };
                  const answers: Record<string, unknown> = {};
                  for (const [name, value] of Object.entries(values)) {
                    const type =
                      name === "dueDate"
                        ? "date"
                        : name === "startsAt" || name === "endsAt"
                          ? "datetime"
                          : "text";
                    const quoted = literal(value);
                    const score = detailsMode === "low" ? 0.5 : 0.99;
                    answers[name] = { ...quoted, type, confidence: score };
                    if (type !== "text") answers[`${name}_literal`] = quoted;
                  }
                  if (input.fields?.taskIntent) {
                    const noIntent = { type: "text", value: null, confidence: 0.99, p_null: 1 };
                    answers.taskTitle =
                      body.nextSteps === "none"
                        ? noIntent
                        : literal(undatedTask ? "Call supplier" : "Review contract");
                    answers.eventTitle =
                      body.nextSteps === "none" || undatedTask
                        ? noIntent
                        : literal("Review contract");
                    answers.taskIntent = body.nextSteps === "none" ? noIntent : literal(taskIntent);
                    answers.eventIntent =
                      body.nextSteps === "none" || undatedTask ? noIntent : literal(eventIntent);
                    answers.primaryIntent =
                      body.nextSteps === "none" || body.nextSteps === "ambiguous"
                        ? noIntent
                        : literal(
                            body.nextSteps === "task-first" || undatedTask
                              ? taskIntent
                              : eventIntent,
                          );
                  }
                  return {
                    model: "clairic",
                    truncated: false,
                    state_text: text,
                    usage: { input_tokens: 100, output_tokens: 0 },
                    answers,
                  };
                }
                return {
                  model: "clairic",
                  truncated: false,
                  usage: { input_tokens: 100, output_tokens: 0 },
                  answers: {
                    invoice_total: {
                      type: "number",
                      value: body.invoice === "missing" ? null : 1250,
                      confidence,
                      p_null: body.invoice === "missing" ? 1 : 0.001,
                    },
                    invoice_total_literal: literal("1250.00"),
                    invoice_currency_literal: literal("EUR"),
                    invoice_total_context: literal("Total due: EUR 1250.00"),
                  },
                };
              },
            } as NonNullable<AppBindings["AI"]>,
          }
        : c.env;
      // A fixed answer for this receipt's one categorisation call; "verified"
      // runs without a model, so only the deterministic sender rules apply.
      // A fixed suggestion answer: Work at 50% (below the 65% bar), or no
      // existing category plus a confident Newsletters pick (ADR 0219).
      const suggestEnv: AppBindings | undefined = body.suggest
        ? {
            ...c.env,
            AI: {
              async run(
                model: string,
                input: { questions?: Record<string, { criteria?: Record<string, string> }> },
              ) {
                await c.env.securityDispatch?.();
                if (model !== "@cf/cloudflare/clef-flash") return { answers: {} };
                const work = Object.entries(input.questions?.category?.criteria ?? {}).find(
                  ([, criterion]) => criterion.startsWith("Work:"),
                )?.[0];
                return {
                  answers: {
                    category:
                      body.suggest === "existing" && work
                        ? { choice: work, probabilities: { [work]: 0.5 } }
                        : { choice: "uncategorized", probabilities: { uncategorized: 0.9 } },
                    ...(body.suggest === "new"
                      ? {
                          new_category: {
                            choice: "newsletters",
                            probabilities: { newsletters: 0.9 },
                          },
                        }
                      : {}),
                    spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } },
                  },
                };
              },
            } as unknown as NonNullable<AppBindings["AI"]>,
          }
        : undefined;
      const inboundEnv: AppBindings = suggestEnv
        ? suggestEnv
        : body.spam
          ? {
              ...c.env,
              AI:
                body.spam === "model"
                  ? ({
                      async run(model: string) {
                        await c.env.securityDispatch?.();
                        if (model !== "@cf/cloudflare/clef-flash") return { answers: {} };
                        return {
                          answers: {
                            category: {
                              choice: "uncategorized",
                              probabilities: { uncategorized: 0.9 },
                            },
                            spam: { choice: "spam", probabilities: { spam: 0.97 } },
                          },
                        };
                      },
                    } as NonNullable<AppBindings["AI"]>)
                  : undefined,
            }
          : fixtureEnv;
      const invoiceWork: Promise<unknown>[] = [];
      let rejected = false;
      const receipt = await receiveInbound(
        {
          from: "sender@incoming.example.test",
          to: recipient,
          rawSize: raw.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(raw);
              controller.close();
            },
          }),
          headers: new Headers(loopMarker ? { "X-Senlo-Forwarded": loopMarker } : {}),
          setReject() {
            rejected = true;
          },
          forward: async () => ({ messageId: "unused-fixture" }),
          reply: async () => ({ messageId: "unused-fixture" }),
        },
        inboundEnv,
        {
          waitUntil: (promise) =>
            syntheticFacts || body.spam || body.suggest || body.direct
              ? invoiceWork.push(promise)
              : c.executionCtx.waitUntil(promise),
        },
        { dispatchForwarding: false, inline: true },
      );
      if (!receipt || rejected)
        throw new HTTPException(409, {
          message: "The local rehearsal could not publish its owned source.",
        });
      if (body.spam || body.suggest || body.direct) await Promise.all(invoiceWork);
      if (syntheticFacts) {
        await Promise.all(invoiceWork);
        const admitted = await ensureManualExtraction(
          fixtureEnv,
          orgId,
          sessionUser(c).id,
          receipt.mailId,
          undefined,
          body.nextSteps ? "next-steps" : detailsMode ? "details" : "invoice",
        );
        if (admitted.state === "ready")
          await processMailExtractions(fixtureEnv, {
            jobIds: [admitted.job.id],
            organizationId: orgId,
            limit: 1,
            manualRequest: {
              organizationId: orgId,
              userId: sessionUser(c).id,
              jobId: admitted.job.id,
            },
          });
      }
      const local = createForwardTransport(c.env);
      const transport: ForwardTransport = {
        provider: "dev-preview",
        prepare: () => local.prepare(),
        async send(message) {
          if (body.mode === "failed") throw new ForwardRefusal("provider_sender_unverified");
          const sent = await local.send(message);
          if (body.mode === "unknown")
            throw new Error("Local forwarding receipt was intentionally unavailable.");
          return sent;
        },
      };
      if (receipt.deliveryIds.length && body.mode !== "held") {
        // The rehearsal request is the administrator's explicit release of its
        // own synthetic copies; "held" stops at the unverified-sender hold.
        for (const id of receipt.deliveryIds) {
          const held = await ownedForwardDelivery(c.var.db, orgId, id);
          if (held.state === "held")
            await reviewHeldForwardDelivery(c.env, orgId, id, {
              revision: held.revision,
              decision: "release",
            });
        }
        for (let offset = 0; offset < receipt.deliveryIds.length; offset += 5)
          await processForwardDeliveries(c.env, {
            limit: 5,
            organizationId: orgId,
            deliveryIds: receipt.deliveryIds.slice(offset, offset + 5),
            transport,
          });
        const owned = await c.var.db
          .select({ id: forwardDelivery.id })
          .from(forwardDelivery)
          .where(
            and(
              eq(forwardDelivery.organizationId, orgId),
              inArray(forwardDelivery.id, receipt.deliveryIds),
            ),
          );
        if (owned.length !== receipt.deliveryIds.length)
          throw new HTTPException(409, {
            message: "Refresh the forwarding journal before continuing the rehearsal.",
          });
      }
      c.var.event.set({ forwardingPreview: true, messageId: receipt.mailId });
      return { fixture: true as const, ...receipt };
    },
  );
}
