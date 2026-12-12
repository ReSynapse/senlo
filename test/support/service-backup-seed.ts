/**
 * Synthetic whole-service backup test support, never a production data seed.
 * Direct storage writes deliberately avoid auth hooks, API initialization, providers,
 * cleanup and clocks. These are synthetic preserved rows, not usable credentials.
 */
import assert from "node:assert/strict";
import { TABLE_ORDER } from "../../scripts/service-backup/catalog-contract.ts";
import {
  offlineMappingPage,
  offlineMappingRoot,
} from "../../scripts/service-backup/import-mapping.ts";
import { offlineSourceRootHash } from "../../scripts/service-backup/source-profile.ts";
import { offlineMappingVerificationIndex } from "../../scripts/service-backup/import-mapping-index.ts";
import {
  sourceFixturePathKey,
  sourceFixtureMetadata,
  sourceFixtureReadySource,
  sourceFixtureFilePacket,
  SourceFixtureInventory,
  SOURCE_FIXTURE_INVENTORY_START,
  sourceFixturePrefixCheckpoint,
  sourceFixturePendingHash,
} from "../../scripts/service-backup/source-fixture.ts";

type Cell = string | number | null | Uint8Array;
type Row = Record<string, Cell>;
type ObjectFixture = {
  key: string;
  bytes: Uint8Array;
  httpMetadata: R2HTTPMetadata;
  customMetadata: Record<string, string>;
  purpose: string;
};
const EPOCH = 1_760_616_000_000;
const ISO = new Date(EPOCH).toISOString();
const EXPIRES = EPOCH + 86_400_000;
const json = JSON.stringify;
const encode = (value: string) => new TextEncoder().encode(value);
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
async function digest(bytes: Uint8Array) {
  const result = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(result)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

/** Seed trusted offline storage only, before the caller acquires its source lease. */
export async function seedWholeServiceBackupFixture(
  db: D1Database,
  bucket: R2Bucket,
  { includeAutomation = false } = {},
) {
  const t = { env: { DB: db, MAIL_FILES: bucket } };
  // The 51 populated tables hold 196 rows. Execution, permanent
  // publication denial history and registration guards are additive and empty.
  const rows = new Map<string, Row[]>([
    ["source_mapping_execution", []],
    ["account_action_proof", []],
    ["account_factor", []],
    ["account_security", []],
    ["account_security_environment", []],
    ["batch_guard", []],
    ["account_session_protection", []],
    ["agent_draft_operation", []],
    ["mail_extraction", []],
    ["mail_extraction_budget", []],
    ["mail_classification_budget", []],
    ["mail_sender_rule", []],
    ["calendar_event_creation", []],
    ["mail_draft_creation", []],
    ["integration_layout", []],
    ["workspace_object_key", []],
    ["public_address_reservation", []],
    ["public_send_usage", []],
    ["terms_acceptance", []],
    ["operator_restriction", []],
    ["object_purge", []],
    ["erasure_outbox", []],
    ["drive_item", []],
    ["drive_version", []],
    ["workspace_ai_setting", []],
    ["chat_usage", []],
    ["address_grant", []],
    ["calendar_event_meeting", []],
    ["calendar_event_attendee", []],
    ["calendar_reminder_setting", []],
    ["calendar_event_reminder", []],
    ["calendar", []],
    ["calendar_hidden", []],
    ["calendar_feed", []],
    ["push_subscription", []],
    ["account_passkey", []],
    ["mail_filter", []],
    ["mail_auto_reply", []],
    ["automation_call", []],

    ["source_mapping_publication_fence", []],
  ]);
  const objects: ObjectFixture[] = [];
  const missingObjects: { key: string; table: string; id: string; reason: string }[] = [];
  const expectedStates: { table: string; id: string; fields: Row }[] = [];
  const add = (table: string, values: Row) => {
    if (table === "mail_source_job")
      values = { folder_mapping: null, publication_head_id: null, ...values };
    if (table === "mail_import_job")
      values = {
        source_journal_id: null,
        mapping_review_id: null,
        mapping_root_sha256: null,
        mapping_index_revision: null,
        predecessor_publication_id: null,
        ...values,
      };
    if (table === "mail_import_entry")
      values = {
        source_mapping_execution_id: null,
        source_item_id: null,
        source_snapshot_verified: 0,
        source_metadata_verified: 0,
        source_spam_verdict: "unknown",
        ...values,
      };
    const entries = rows.get(table) ?? [];
    entries.push(values);
    rows.set(table, entries);
  };
  const expect = (table: string, id: string, fields: Row) =>
    expectedStates.push({ table, id, fields });
  const addObject = (key: string, bytes: Uint8Array, purpose: string, contentType: string) => {
    objects.push({
      key,
      bytes,
      purpose,
      httpMetadata: { contentType, cacheControl: "private, no-store" },
      customMetadata: { fixture: "synthetic-service-backup", purpose },
    });
    return key;
  };

  // Globals deliberately include non-ASCII, JSON, NULL, empty text and secret-like
  // synthetic values. The JWKS value is opaque fixture material, not a signing key.
  add("attachment_sweep", { id: "main", cursor: "mail-files/before-resume" });
  add("jwks", {
    id: "fixture-key",
    public_key: "SYNTHETIC-PUBLIC-KEY",
    private_key: "SYNTHETIC-PRIVATE-KEY-NOT-USABLE",
    created_at: EPOCH,
    expires_at: EXPIRES,
    alg: "ES256",
    crv: "P-256",
  });
  add("oauth_client_assertion", { id: "synthetic-assertion-jti", expires_at: EXPIRES });
  add("oauth_resource", {
    id: "fixture-resource",
    identifier: "https://resource.example.test/mcp",
    name: "Synthetic mail resource",
    allowed_scopes: json(["mail:read", "calendar:read"]),
    custom_claims: json({ fixture: true }),
    created_at: EPOCH,
    updated_at: EPOCH,
    policy_version: 3,
    disabled: 0,
    metadata: json({ purpose: "backup" }),
  });
  add("webhook_event", {
    id: "polar:synthetic-webhook-accepted",
    type: "subscription.updated",
    received_at: EPOCH,
  });
  add("webhook_event", {
    id: "polar:synthetic-webhook-domain-paid",
    type: "order.paid",
    received_at: EPOCH + 1,
  });

  for (const prefix of ["alpha", "beta"]) {
    const id = (name: string) => {
      const attempt = ["accepted", "unknown", "conflict", "sending"].indexOf(
        name.replace("attempt-", ""),
      );
      return name.startsWith("attempt-") && attempt >= 0
        ? `00000000-0000-4000-800${prefix === "alpha" ? "1" : "2"}-00000000000${attempt + 1}`
        : `fixture-${prefix}-${name}`;
    };
    const owner = id("user"),
      org = id("org"),
      box = id("mailbox"),
      category = id("category"),
      domain = id("domain");
    const address = `owner@${prefix}.example.test`;
    const domainName = `${prefix}.example.test`;
    const scopes = json(["mail:read", "calendar:read"]);
    add("user", {
      id: owner,
      name: `Synthetic ${prefix} — λ`,
      email: `${prefix}@identity.example.test`,
      email_verified: 1,
      image: null,
      created_at: EPOCH,
      updated_at: EPOCH,
    });
    add("organization", {
      id: org,
      name: `Synthetic ${prefix}`,
      slug: `synthetic-${prefix}`,
      created_at: EPOCH,
      metadata: json({ fixture: true, nested: { number: 0, null: null } }),
    });
    add("member", {
      id: id("member"),
      organization_id: org,
      user_id: owner,
      role: "owner",
      created_at: EPOCH,
    });
    add("session", {
      id: id("session"),
      token: `SYNTHETIC-SESSION-${prefix}`,
      user_id: owner,
      active_organization_id: org,
      expires_at: EXPIRES,
      created_at: EPOCH,
      updated_at: EPOCH,
      ip_address: "192.0.2.1",
      user_agent: "Synthetic offline fixture",
    });
    add("account", {
      id: id("account"),
      account_id: `synthetic-${prefix}`,
      provider_id: "synthetic-oidc",
      user_id: owner,
      access_token: `SYNTHETIC-OIDC-ACCESS-${prefix}`,
      refresh_token: `SYNTHETIC-OIDC-REFRESH-${prefix}`,
      id_token: null,
      access_token_expires_at: EXPIRES,
      refresh_token_expires_at: EXPIRES + 1,
      scope: "openid email",
      password: null,
      created_at: EPOCH,
      updated_at: EPOCH,
    });
    add("verification", {
      id: id("verification"),
      identifier: `synthetic-verification-${prefix}`,
      value: json({ token: `SYNTHETIC-VERIFICATION-${prefix}`, organizationId: org }),
      expires_at: EXPIRES,
      created_at: EPOCH,
      updated_at: EPOCH,
    });
    add("invitation", {
      id: id("invitation"),
      organization_id: org,
      inviter_id: owner,
      email: `invitee-${prefix}@example.test`,
      role: "member",
      status: "pending",
      expires_at: EXPIRES,
      created_at: EPOCH,
    });
    add("sso_provider", {
      id: id("sso"),
      issuer: "https://idp.example.test",
      oidc_config: json({
        clientId: `synthetic-${prefix}`,
        clientSecret: "SYNTHETIC-NOT-USABLE",
      }),
      saml_config: null,
      user_id: owner,
      provider_id: id("sso-provider"),
      organization_id: org,
      domain: domainName,
      domain_verified: 1,
    });
    add("oauth_client", {
      id: id("oauth-client-row"),
      client_id: id("oauth-client"),
      client_secret: "SYNTHETIC-CLIENT-SECRET-NOT-USABLE",
      user_id: owner,
      disabled: 0,
      skip_consent: 0,
      name: `Synthetic ${prefix} agent`,
      redirect_uris: json(["https://client.example.test/callback"]),
      grant_types: json(["authorization_code", "refresh_token"]),
      response_types: json(["code"]),
      scopes,
      client_credentials_scopes: "[]",
      require_pkce: 1,
      created_at: EPOCH,
      updated_at: EPOCH,
      metadata: json({ fixture: true }),
      reference_id: org,
    });
    add("oauth_client_resource", {
      id: id("client-resource"),
      client_id: id("oauth-client"),
      resource_id: "https://resource.example.test/mcp",
      metadata: "{}",
      created_at: EPOCH,
    });
    add("oauth_consent", {
      id: id("consent"),
      client_id: id("oauth-client"),
      user_id: owner,
      reference_id: org,
      resources: json(["https://resource.example.test/mcp"]),
      requested_user_info_claims: "[]",
      scopes,
      created_at: EPOCH,
      updated_at: EPOCH,
    });
    add("oauth_refresh_token", {
      id: id("refresh"),
      token: `SYNTHETIC-REFRESH-${prefix}`,
      client_id: id("oauth-client"),
      session_id: id("session"),
      user_id: owner,
      reference_id: org,
      authorization_code_id: id("authorization-code-not-a-table"),
      resources: json(["https://resource.example.test/mcp"]),
      expires_at: EXPIRES,
      created_at: EPOCH,
      revoked: prefix === "beta" ? EPOCH + 100 : null,
      rotated_at: EPOCH + 50,
      rotation_replay_response: json({ access_token: "SYNTHETIC-ROTATION-RECEIPT" }),
      rotation_replay_expires_at: EXPIRES,
      scopes,
    });
    add("oauth_access_token", {
      id: id("access"),
      token: `SYNTHETIC-ACCESS-${prefix}`,
      client_id: id("oauth-client"),
      session_id: id("session"),
      user_id: owner,
      reference_id: org,
      refresh_id: id("refresh"),
      expires_at: EXPIRES,
      created_at: EPOCH,
      revoked: prefix === "beta" ? EPOCH + 100 : null,
      scopes,
    });
    add("billing_account", {
      organization_id: org,
      plan: prefix === "alpha" ? "pro" : "free",
      status: prefix === "alpha" ? "active" : null,
      polar_customer_id: `synthetic-customer-${prefix}`,
      polar_subscription_id: prefix === "alpha" ? "synthetic-subscription" : null,
      current_period_end: EXPIRES,
      cancel_at_period_end: prefix === "alpha" ? 1 : 0,
      state_at: EPOCH,
      updated_at: EPOCH,
    });
    add("mail_domain", {
      id: domain,
      organization_id: org,
      name: domainName,
      verification_token: `SYNTHETIC-DOMAIN-TOKEN-${prefix}`,
      state: "active",
      zone_id: `synthetic-zone-${prefix}`,
      nameservers: json(["ns1.example.test", "ns2.example.test"]),
      created_at: ISO,
    });
    add("domain_claim", { name: domainName, domain_id: domain });
    add("domain_order", {
      id: id("order"),
      organization_id: org,
      domain_id: domain,
      amount: 1234,
      renewal_amount: 1500,
      currency: "usd",
      state: "registering",
      checkout_id: id("synthetic-checkout"),
      polar_order_id: id("synthetic-paid-order"),
      registrant_contact: json({
        firstName: "Synthetic",
        lastName: "Fixture",
        email: `${prefix}@contact.example.test`,
      }),
      created_at: ISO,
    });
    add("domain_purchase_lock", { name: domainName, order_id: id("order") });
    add("mailbox", {
      id: box,
      organization_id: org,
      user_id: owner,
      address,
      name: `Synthetic ${prefix} mailbox`,
    });
    add("mail_domain_routing", {
      domain_id: domain,
      organization_id: org,
      catch_all_mailbox_id: box,
      revision: 4,
    });
    add("mail_category", {
      id: category,
      organization_id: org,
      name: "Synthetic Clients",
      description: "Preserve category identity",
      color: "violet",
    });

    const binary = new Uint8Array([0, 255, 128, 13, 10, 0, 65, prefix === "alpha" ? 1 : 2]);
    const binaryHash = await digest(binary);
    const original = encode(
      `From: Synthetic Sender <sender@example.test>\r\nTo: ${address}\r\nReply-To: reply@example.test\r\nMessage-ID: <${id("rfc")}@example.test>\r\nSubject: Synthetic original\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic original body λ\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="proof.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(binary).toString("base64")}\r\n--fixture--\r\n`,
    );
    const reconstructed = encode(
      `From: ${address}\r\nTo: recipient@example.test\r\nCc: visible@example.test\r\nMessage-ID: <${id("sent-rfc")}@example.test>\r\nSubject: Synthetic accepted\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic normalized body λ\r\n`,
    );
    const originalHash = await digest(original),
      reconstructedHash = await digest(reconstructed);
    const baseMail = (name: string) => ({
      id: id(name),
      organization_id: org,
      mailbox_id: box,
      sender: "sender@example.test",
      recipient: address,
      envelope_to: address,
      cc: "",
      bcc: "",
      header_to: json([address]),
      reply_to: json(["reply@example.test"]),
      rfc_message_id: `<${id(name)}@example.test>`,
      in_reply_to: "[]",
      references: "[]",
      provider_message_id: null,
      headers_known: 1,
      sender_name: "Synthetic Sender",
      subject: `Synthetic ${name}`,
      body: "Synthetic normalized body λ",
      folder: "inbox",
      origin_folder: "inbox",
      spam_verdict: "unknown",
      spam_source: "none",
      spam_revision: 0,
      spam_classified_at: null,
      unread: 1,
      starred: 0,
      category_id: category,
      confidence: null,
      classification_model: null,
      received_at: ISO,
      message_id: `<${id(name)}@example.test>`,
      source: "inbound",
      has_original: 0,
      content_truncated: 0,
      reply_to_id: null,
      is_demo: 0,
      delivery_state: "idle",
      active_send_attempt_id: null,
      send_revision: 0,
      attachment_revision: 0,
    });
    const live = {
      ...baseMail("original"),
      has_original: 1,
      body: "Synthetic original body λ",
      attachment_revision: 1,
      message_id: `<${id("rfc")}@example.test>`,
      rfc_message_id: `<${id("rfc")}@example.test>`,
      subject: "Synthetic original",
    };
    const spamTrash = {
      ...baseMail("spam-trash"),
      folder: "trash",
      spam_verdict: "spam",
      spam_source: "manual",
      spam_revision: 7,
      spam_classified_at: ISO,
      starred: 1,
    };
    const spam = {
      ...baseMail("spam"),
      folder: "spam",
      source: "import",
      envelope_to: null,
      spam_verdict: "spam",
      spam_source: "proton_import",
      spam_revision: 0,
      spam_classified_at: ISO,
    };
    for (const message of [live, spamTrash, spam]) add("mail", message);
    expect("mail", id("spam-trash"), { folder: "trash", spam_verdict: "spam", spam_revision: 7 });
    expect("mail", id("spam"), {
      folder: "spam",
      spam_source: "proton_import",
      envelope_to: null,
    });
    for (const state of ["accepted", "unknown", "conflict", "sending"] as const) {
      const accepted = state === "accepted";
      const message = {
        ...baseMail(state),
        sender: address,
        recipient: "recipient@example.test",
        envelope_to: null,
        cc: "visible@example.test",
        bcc: "hidden@example.test",
        header_to: json(["recipient@example.test"]),
        reply_to: "[]",
        rfc_message_id: accepted ? `<${id("sent-rfc")}@example.test>` : null,
        folder: accepted ? "sent" : "drafts",
        origin_folder: accepted ? "sent" : "drafts",
        source: "native",
        delivery_state: accepted ? "sent" : state === "sending" ? "sending" : "uncertain",
        active_send_attempt_id: id(`attempt-${state}`),
        send_revision: 6,
        provider_message_id: accepted ? id("provider-accepted") : null,
        has_original: accepted ? 1 : 0,
      };
      add("mail", message);
      const snapshot = {
        from: address,
        to: "recipient@example.test",
        cc: "visible@example.test",
        bcc: "hidden@example.test",
        subject: message.subject,
        revision: 6,
        attachmentRevision: 0,
        payloadHash: await digest(
          encode(
            json({
              from: address,
              to: "recipient@example.test",
              cc: "visible@example.test",
              bcc: "hidden@example.test",
              subject: message.subject,
              text: message.body,
              replyTo: [],
              inReplyTo: [],
              references: [],
              attachmentRevision: 0,
            }),
          ),
        ),
      };
      add("mail_send_attempt", {
        id: id(`attempt-${state}`),
        organization_id: org,
        mail_id: message.id,
        mailbox_id: box,
        origin: "restored",
        state,
        revision: 2,
        attempt_token: state === "sending" ? id("retained-send-lease") : null,
        lease_until: state === "sending" ? EPOCH - 1 : 0,
        created_at: EPOCH - 100,
        started_at: EPOCH - 90,
        updated_at: EPOCH,
        initiated_by: owner,
        reason:
          state === "unknown"
            ? "provider_timeout"
            : state === "conflict"
              ? "late_acceptance_after_not_accepted"
              : null,
        provider_message_id: accepted || state === "conflict" ? id(`provider-${state}`) : null,
        rfc_message_id: accepted ? message.rfc_message_id : null,
        acceptance_source: accepted || state === "conflict" ? "provider" : null,
        review_outcome: state === "conflict" ? "not_accepted" : null,
        reviewed_by: state === "conflict" ? owner : null,
        reviewed_at: state === "conflict" ? EPOCH - 1 : null,
        snapshot: json(snapshot),
      });
      expect("mail", String(message.id), {
        folder: message.folder,
        delivery_state: message.delivery_state,
        active_send_attempt_id: id(`attempt-${state}`),
        bcc: "hidden@example.test",
      });
      expect("mail_send_attempt", id(`attempt-${state}`), { state, revision: 2 });
    }
    const notionId = (n: number) =>
      `10000000-0000-4000-800${prefix === "alpha" ? "1" : "2"}-${String(n).padStart(12, "0")}`;
    const connectionId = notionId(1),
      mappingId = notionId(2),
      workspaceId = notionId(3);
    const fields = {
      title: "title",
      project: "project%3Aid",
      assignees: "people",
      due: "date",
      source: "source",
      reference: "reference",
    };
    add("notion_connection", {
      id: connectionId,
      organization_id: org,
      state: "reconnect_required",
      revision: 7,
      workspace_id: workspaceId,
      workspace_name: "Synthetic Notion 客户",
      bot_id: notionId(4),
      access_ciphertext: "SYNTHETIC-ENCRYPTED-ACCESS-NOT-USABLE",
      refresh_ciphertext: "SYNTHETIC-ENCRYPTED-REFRESH-NOT-USABLE",
      token_generation: 17,
      refresh_state: prefix === "alpha" ? "unknown" : "refreshing",
      refresh_attempt_token: id("notion-refresh-lease"),
      refresh_lease_until: EPOCH - 1,
      active_connect_intent_id: notionId(5),
      connected_by: owner,
      connected_at: EPOCH - 100,
      created_at: EPOCH - 200,
      updated_at: EPOCH,
    });
    expect("notion_connection", connectionId, {
      state: "reconnect_required",
      token_generation: 17,
      refresh_state: prefix === "alpha" ? "unknown" : "refreshing",
      access_ciphertext: "SYNTHETIC-ENCRYPTED-ACCESS-NOT-USABLE",
    });
    for (const [n, state] of [
      [5, "exchanging"],
      [6, "unknown"],
    ] as const) {
      add("notion_oauth_state", {
        id: notionId(n),
        organization_id: org,
        user_id: owner,
        session_id: id("session"),
        channel: n === 5 ? "native" : "web",
        connection_id: connectionId,
        connection_revision: 7,
        state_hash: await digest(encode(id(`notion-state-${n}`))),
        state,
        revision: 2,
        claim_token: id(`notion-oauth-lease-${n}`),
        lease_until: EPOCH - 1,
        expires_at: EXPIRES,
        grant_hash: null,
        reason: state === "unknown" ? "timeout" : null,
        created_at: EPOCH - 100,
        updated_at: EPOCH,
        completed_at: null,
      });
      expect("notion_oauth_state", notionId(n), { state, revision: 2 });
    }
    add("notion_mapping", {
      id: mappingId,
      organization_id: org,
      connection_id: connectionId,
      workspace_id: workspaceId,
      data_source_id: notionId(10),
      data_source_name: "Synthetic task destination",
      project_data_source_id: notionId(11),
      fields: json(fields),
      schema_hash: await digest(encode(json(fields))),
      enabled: 0,
      revision: 9,
      created_by: owner,
      created_at: EPOCH - 100,
      updated_at: EPOCH,
    });
    for (const [n, state, mailName] of [
      [20, "created", "original"],
      [30, "unknown", "spam"],
      [40, "conflict", "spam-trash"],
      [50, "writing", "accepted"],
    ] as const) {
      const taskId = notionId(n),
        attemptId = notionId(n + 1),
        pageId = notionId(n + 2);
      const reference = `senlo-task:${taskId}`;
      const payload = {
        snapshot: {
          title: `Synthetic ${state} task`,
          notes: "Explicit synthetic task notes λ",
          projectId: notionId(12),
          assigneeIds: [notionId(13)],
          dueDate: "2026-10-20",
          workspaceId,
          dataSourceId: notionId(10),
          mappingRevision: 9,
          sourceMailId: id(mailName),
          sourceUrl: `https://suite.example.test/app/mail/${id(mailName)}`,
          reference,
        },
        fields,
        schemaHash: await digest(encode(json(fields))),
      };
      add("notion_task", {
        id: taskId,
        organization_id: org,
        mail_id: id(mailName),
        source_mail_id: id(mailName),
        source_identity: id(mailName),
        workspace_id: workspaceId,
        data_source_id: notionId(10),
        connection_id: connectionId,
        reference,
        state: state === "created" || state === "conflict" ? state : "open",
        revision: 3,
        active_attempt_id: attemptId,
        page_id: state === "created" || state === "conflict" ? pageId : null,
        created_at: EPOCH - 100,
        updated_at: EPOCH,
      });
      add("notion_task_attempt", {
        id: attemptId,
        organization_id: org,
        task_id: taskId,
        connection_id: connectionId,
        mapping_id: mappingId,
        mapping_revision: 9,
        token_generation: 16,
        initiated_by: owner,
        state,
        revision: 4,
        input_hash: await digest(encode(json(payload))),
        payload: json(payload),
        attempt_token: state === "writing" ? id("notion-create-lease") : null,
        lease_until: state === "writing" ? EPOCH - 1 : 0,
        page_id: state === "created" || state === "conflict" ? pageId : null,
        evidence_page_ids: json(
          state === "conflict" ? [pageId, notionId(n + 3)] : state === "created" ? [pageId] : [],
        ),
        reason: state === "conflict" ? "multiple_matches" : state === "unknown" ? "timeout" : null,
        created_at: EPOCH - 100,
        started_at: EPOCH - 90,
        updated_at: EPOCH,
      });
      expect("notion_task_attempt", attemptId, { state, revision: 4, payload: json(payload) });
    }
    add("calendar_event", {
      id: id("event"),
      organization_id: org,
      title: "Synthetic linked event",
      revision: 3,
      starts_at: "2025-10-27T09:00:00.000Z",
      ends_at: "2025-10-27T09:30:00.000Z",
      timezone: "Europe/Brussels",
      // Raw TEXT cells keep NUL and non-ASCII bytes through capture and restore.
      location: "Synthetic room\nNUL:\u0000 Unicode: café 🌱",
      attendees: "recipient@example.test",
      source_mail_id: id("original"),
      is_demo: 0,
    });

    const attachmentKey = addObject(
      `mail-files/${org}/proof.bin`,
      binary,
      "ready-attachment",
      "application/octet-stream",
    );
    const stagedKey = addObject(
      `mail-files/${org}/staged.bin`,
      binary.slice().reverse(),
      "staged-import",
      "application/octet-stream",
    );
    const stagedBytes = objects.find((object) => object.key === stagedKey)!.bytes;
    const stagedHash = await digest(stagedBytes);
    const missingKey = `mail-files/${org}/missing.bin`;
    const attachmentBase = {
      organization_id: org,
      filename: "proof.bin",
      content_type: "application/octet-stream",
      disposition: "attachment",
      content_id: null,
      size: binary.length,
      sha256: binaryHash,
      created_at: EPOCH - 2 * 86400000,
    };
    add("mail_attachment", {
      ...attachmentBase,
      id: id("attachment"),
      mail_id: id("original"),
      object_key: attachmentKey,
      state: "ready",
    });
    add("mail_attachment", {
      ...attachmentBase,
      id: id("staged-attachment"),
      mail_id: null,
      object_key: stagedKey,
      state: "pending",
      sha256: stagedHash,
    });
    add("mail_attachment", {
      ...attachmentBase,
      id: id("missing-attachment"),
      mail_id: null,
      object_key: missingKey,
      state: "pending",
    });
    missingObjects.push({
      key: missingKey,
      table: "mail_attachment",
      id: id("missing-attachment"),
      reason: "Reservation committed before object upload; absence must survive restore",
    });
    addObject(
      `orphan/${prefix}/no-d1-row.bin`,
      new Uint8Array([0, 0, 255, 42]),
      "orphan-no-row",
      "application/octet-stream",
    );
    for (const [name, bytes, hash, mimeKind, mailId] of [
      ["original", original, originalHash, "original", id("original")],
      ["reconstructed", reconstructed, reconstructedHash, "reconstructed", id("accepted")],
    ] as const) {
      const key = addObject(
        `mail-originals/${org}/${name}.eml`,
        bytes,
        `${mimeKind}-mime`,
        "message/rfc822",
      );
      add("mail_original", {
        id: id(`mime-${name}`),
        organization_id: org,
        mailbox_id: box,
        mail_id: mailId,
        candidate_mail_id: mailId,
        source: name === "original" ? "inbound" : "portable",
        ingestion: name === "original" ? "inbound" : "import",
        mime_kind: mimeKind,
        source_key: hash,
        copy_key: name,
        sha256: hash,
        size: bytes.length,
        object_key: key,
        metadata: json({ fixture: true, kind: mimeKind }),
        evidence_object_key:
          name === "original"
            ? addObject(
                `mail-evidence/${org}/original.json`,
                encode(json({ source: "synthetic", metadata: "{opaque}", labels: ["客户"] })),
                "source-evidence",
                "application/json",
              )
            : null,
        evidence_sha256:
          name === "original"
            ? await digest(
                encode(json({ source: "synthetic", metadata: "{opaque}", labels: ["客户"] })),
              )
            : null,
        evidence_size:
          name === "original"
            ? encode(json({ source: "synthetic", metadata: "{opaque}", labels: ["客户"] })).length
            : null,
        labels: json(["Synthetic", "客户"]),
        state: "ready",
        lease_until: 0,
        attempt: null,
        created_at: EPOCH,
      });
    }
    const missingOriginalKey = `mail-originals/${org}/missing.eml`;
    add("mail_original", {
      id: id("missing-original"),
      organization_id: org,
      mailbox_id: box,
      mail_id: null,
      candidate_mail_id: id("candidate-never-published"),
      source: "proton",
      ingestion: "import",
      mime_kind: "original",
      source_key: "missing-original",
      copy_key: "pending",
      sha256: originalHash,
      size: original.length,
      object_key: missingOriginalKey,
      metadata: "{}",
      labels: "[]",
      state: "pending",
      lease_until: EPOCH - 1,
      attempt: id("retained-original-lease"),
      created_at: EPOCH - 2 * 86400000,
    });
    missingObjects.push({
      key: missingOriginalKey,
      table: "mail_original",
      id: id("missing-original"),
      reason: "Interrupted original reservation with no published mail or object",
    });
    add("mail_import_job", {
      id: id("job"),
      organization_id: org,
      mailbox_id: box,
      name: "Synthetic interrupted portable import",
      source: "portable",
      expected_count: 2,
      metadata: json({ fixture: true }),
      state: "active",
      created_at: ISO,
    });
    add("mail_import_job", {
      id: id("complete-job"),
      organization_id: org,
      mailbox_id: box,
      name: "Synthetic complete Proton import",
      source: "proton",
      expected_count: 1,
      metadata: "{}",
      state: "complete",
      created_at: ISO,
    });
    const entryBase = {
      organization_id: org,
      job_id: id("job"),
      filename: "message.eml",
      sha256: originalHash,
      size: original.length,
      metadata: json({
        fixture: true,
        note: "Opaque journal bytes are preserved; not a valid portable descriptor",
      }),
      folder: "archive",
      origin_folder: "inbox",
      received_at: ISO,
      unread: 1,
      starred: 0,
      labels: json(["Synthetic"]),
      mail_id: null,
    };
    add("mail_import_entry", {
      ...entryBase,
      id: id("entry-staged"),
      source_key: "staged-source",
      state: "importing",
      reason: "object_receipt_unknown",
    });
    add("mail_import_entry", {
      ...entryBase,
      id: id("entry-rejected"),
      source_key: "rejected-source",
      state: "rejected",
      reason: "Synthetic rejected source",
    });
    add("mail_import_entry", {
      ...entryBase,
      id: id("entry-imported"),
      job_id: id("complete-job"),
      source_key: "proton-source",
      state: "imported",
      reason: null,
      folder: "spam",
      mail_id: id("spam"),
    });
    add("mail_import_file", {
      id: id("staged-file"),
      organization_id: org,
      entry_id: id("entry-staged"),
      source_file_id: id("source-file"),
      attachment_id: id("staged-attachment"),
      sha256: stagedHash,
      size: stagedBytes.length,
    });
    const importObjectId = id("v2-object"),
      readyAttempt = id("v2-ready"),
      unknownAttempt = id("v2-unknown");
    addObject(
      `mail-import-v2/chunks/${importObjectId}/1`,
      binary,
      "import-chunk",
      "application/octet-stream",
    );
    const sealedKey = addObject(
      `mail-import-v2/sealed/${importObjectId}/${readyAttempt}`,
      binary,
      "import-sealed",
      "application/octet-stream",
    );
    const unknownKey = `mail-import-v2/sealed/${importObjectId}/${unknownAttempt}`;
    add("mail_import_object", {
      id: importObjectId,
      organization_id: org,
      entry_id: id("entry-staged"),
      role: "attachment",
      source_id: id("source-v2-file"),
      size: binary.length,
      sha256: binaryHash,
      chunks: json([{ size: binary.length, sha256: binaryHash }]),
      received_mask: 1,
      state: "ready",
      current_attempt_id: readyAttempt,
      lease_until: 0,
      created_at: EPOCH,
    });
    add("mail_import_object_attempt", {
      id: readyAttempt,
      organization_id: org,
      object_id: importObjectId,
      object_key: sealedKey,
      upload_id: "synthetic-completed-upload",
      state: "ready",
      etag: "synthetic-etag",
      version: "synthetic-version",
      created_at: EPOCH,
    });
    add("mail_import_object_attempt", {
      id: unknownAttempt,
      organization_id: org,
      object_id: importObjectId,
      object_key: unknownKey,
      upload_id: "synthetic-unknown-upload",
      state: "unknown",
      etag: null,
      version: null,
      created_at: EPOCH - 1,
    });
    expect("mail_import_object", importObjectId, {
      state: "ready",
      received_mask: 1,
      current_attempt_id: readyAttempt,
    });
    expect("mail_import_object_attempt", unknownAttempt, {
      state: "unknown",
      upload_id: "synthetic-unknown-upload",
    });
    missingObjects.push({
      key: unknownKey,
      table: "mail_import_object_attempt",
      id: unknownAttempt,
      reason: "Unknown multipart completion is retained but never replayed by recovery",
    });
    const sourceJob = id("source-job"),
      sourceInventory = new SourceFixtureInventory(),
      partialBytes = prefix === "alpha" ? new Uint8Array(1024 * 1024).fill(61) : null;
    const pendingPrefixHash = partialBytes ? await digest(partialBytes) : null;
    let partialState: string | null = null,
      pendingHash = binaryHash;
    if (partialBytes) {
      partialState = json(sourceFixturePrefixCheckpoint);
      pendingHash = sourceFixturePendingHash(partialBytes, binary);
    }
    const sourceFiles = [
      {
        name: "retained",
        path: "source/rejected.eml",
        size: binary.length,
        sha256: binaryHash,
        chunks: 1,
        lastModified: EPOCH,
      },
      {
        name: "pending",
        path: "source/unrecognized.bin",
        size: binary.length + (partialBytes ? 4 * partialBytes.length : 0),
        sha256: pendingHash,
        chunks: partialBytes ? 5 : 1,
        lastModified: EPOCH,
      },
      {
        name: "empty",
        path: "source/empty.bin",
        size: 0,
        sha256: await digest(new Uint8Array()),
        chunks: 0,
        lastModified: EPOCH,
      },
    ].sort((a, b) => sourceFixturePathKey(a.path).localeCompare(sourceFixturePathKey(b.path)));
    for (const [ordinal, file] of sourceFiles.entries()) {
      const { name, ...facts } = file,
        fileId = id("source-" + name),
        partId = id("source-part-" + name),
        verified = name !== "pending",
        partial = name === "pending" && partialBytes !== null,
        fileState = verified ? "verified" : partial ? "verifying" : "uploading",
        verifiedChunks = verified ? file.chunks : partial ? 4 : 0;
      sourceInventory.add(
        sourceFixturePathKey(file.path),
        await digest(sourceFixtureFilePacket(facts, 256 * 1024)),
      );
      add("mail_source_file", {
        id: fileId,
        organization_id: org,
        job_id: sourceJob,
        ordinal,
        path: json(file.path),
        path_key: sourceFixturePathKey(file.path),
        size: file.size,
        sha256: file.sha256,
        last_modified: EPOCH,
        chunks: file.chunks,
        state: fileState,
        verified_chunks: verifiedChunks,
        hash_state: partial ? partialState : null,
        reason: null,
        created_at: ISO,
      });
      expect("mail_source_file", fileId, {
        state: fileState,
        verified_chunks: verifiedChunks,
        hash_state: partial ? partialState : null,
      });
      if (file.chunks) {
        add("mail_source_part", {
          id: partId,
          organization_id: org,
          file_id: fileId,
          part_index: 0,
          chunks: json([
            ...(partial
              ? Array.from({ length: 4 }, () => ({
                  size: partialBytes!.length,
                  sha256: pendingPrefixHash!,
                }))
              : []),
            { size: binary.length, sha256: binaryHash },
          ]),
          received_mask: verified ? 1 : partial ? 15 : 0,
          created_at: ISO,
        });
        if (partial)
          for (let index = 0; index < 4; index++)
            addObject(
              `mail-source/${partId}/${index}`,
              partialBytes!,
              "raw-source-prefix",
              "application/octet-stream",
            );
        const key = `mail-source/${partId}/${partial ? 4 : 0}`;
        if (verified) addObject(key, binary, "raw-source-chunk", "application/octet-stream");
        else
          missingObjects.push({
            key,
            table: "mail_source_part",
            id: partId,
            reason:
              "Unconfirmed raw source chunk is retained as missing, never uploaded by recovery",
          });
      }
    }
    add("mail_source_job", {
      id: sourceJob,
      organization_id: org,
      mailbox_id: box,
      name: "Synthetic source evidence",
      root: json({
        format: "senlo-source-plan-v2",
        source: "eml",
        totalCount: 1,
        readyCount: 0,
        rejectedCount: 1,
        unrecognizedCount: 2,
        sourceFileCount: 3,
        sourceBytes: sourceFiles.reduce((sum, file) => sum + file.size, 0),
        sourceFilesSha256: sourceInventory.digest(),
        inventorySha256: "a".repeat(64),
        mboxDialect: null,
        labels: null,
      }),
      state: "staging",
      verified_files: 0,
      verified_bytes: 0,
      inventory_hash: SOURCE_FIXTURE_INVENTORY_START,
      last_path_key: null,
      items_state: "staging",
      verified_items: 0,
      ready_items: 0,
      rejected_items: 0,
      items_hash: null,
      created_at: ISO,
    });
    sourceInventory.destroy();
    expect("mail_source_job", sourceJob, { state: "staging", verified_files: 0 });
    const itemJob = id("item-job"),
      itemFile = id("item-file"),
      itemPart = id("item-part"),
      itemId = id("source-item"),
      itemPath = "source/rejected.eml",
      itemKey = sourceFixturePathKey(itemPath),
      record = {
        ordinal: 0,
        sourceKey: itemKey,
        filename: itemPath,
        issue: "invalid_metadata",
        notes: ["Synthetic missing date; source remains retained."],
        folder: "inbox",
        originFolder: "inbox",
        receivedAt: null,
        unread: true,
        starred: false,
        labels: [],
        labelCount: 0,
        labelsIncomplete: false,
        metadata: null,
        generatedMetadata: null,
        source: { path: itemPath, start: 0, end: binary.length, dialect: null },
        rawSize: binary.length,
        normalized: null,
        mime: null,
      },
      recordBytes = new Uint8Array(sourceFixtureMetadata(record)),
      recordHash = await digest(recordBytes),
      itemInventory = new SourceFixtureInventory(),
      fileInventory = new SourceFixtureInventory(),
      completeItem = prefix === "alpha";
    itemInventory.add(itemKey, recordHash);
    fileInventory.add(
      itemKey,
      await digest(
        sourceFixtureFilePacket({
          path: itemPath,
          size: binary.length,
          sha256: binaryHash,
          chunks: 1,
          lastModified: EPOCH,
        }),
      ),
    );
    const itemDigest = itemInventory.digest(),
      fileDigest = fileInventory.digest();
    add("mail_source_job", {
      id: itemJob,
      organization_id: org,
      mailbox_id: box,
      name: "Synthetic item evidence",
      root: json({
        format: "senlo-source-plan-v2",
        source: "eml",
        totalCount: 1,
        readyCount: 0,
        rejectedCount: 1,
        unrecognizedCount: 0,
        sourceFileCount: 1,
        sourceBytes: binary.length,
        sourceFilesSha256: fileDigest,
        inventorySha256: itemDigest,
        mboxDialect: null,
        labels: null,
      }),
      state: "source_verified",
      verified_files: 1,
      verified_bytes: binary.length,
      inventory_hash: fileDigest,
      last_path_key: itemKey,
      items_state: completeItem ? "verified" : "staging",
      verified_items: completeItem ? 1 : 0,
      ready_items: 0,
      rejected_items: completeItem ? 1 : 0,
      items_hash: completeItem ? itemDigest : null,
      created_at: ISO,
    });
    add("mail_source_file", {
      id: itemFile,
      organization_id: org,
      job_id: itemJob,
      ordinal: 0,
      path: json(itemPath),
      path_key: itemKey,
      size: binary.length,
      sha256: binaryHash,
      last_modified: EPOCH,
      chunks: 1,
      state: "verified",
      verified_chunks: 1,
      hash_state: null,
      reason: null,
      created_at: ISO,
    });
    add("mail_source_part", {
      id: itemPart,
      organization_id: org,
      file_id: itemFile,
      part_index: 0,
      chunks: json([{ size: binary.length, sha256: binaryHash }]),
      received_mask: 1,
      created_at: ISO,
    });
    addObject(`mail-source/${itemPart}/0`, binary, "item-source-chunk", "application/octet-stream");
    add("mail_source_item", {
      id: itemId,
      organization_id: org,
      job_id: itemJob,
      ordinal: 0,
      source_key: itemKey,
      size: recordBytes.length,
      sha256: recordHash,
      chunks: json([{ size: recordBytes.length, sha256: recordHash }]),
      received_mask: completeItem ? 1 : 0,
      state: completeItem ? "verified" : "staging",
      preview: completeItem
        ? json({
            filename: itemPath,
            filenameShortened: false,
            issue: "invalid_metadata",
            receivedAt: null,
            folder: "inbox",
            unread: true,
            starred: false,
            labelCount: 0,
          })
        : null,
      source_file_id: completeItem ? itemFile : null,
      metadata_file_id: null,
      created_at: ISO,
    });
    if (completeItem)
      addObject(
        `mail-source-item/${itemId}/0`,
        recordBytes,
        "source-item-record",
        "application/octet-stream",
      );
    else
      missingObjects.push({
        key: `mail-source-item/${itemId}/0`,
        table: "mail_source_item",
        id: itemId,
        reason: "Unconfirmed source record is not fabricated during recovery",
      });
    expect("mail_source_item", itemId, {
      state: completeItem ? "verified" : "staging",
      received_mask: completeItem ? 1 : 0,
      preview: completeItem
        ? json({
            filename: itemPath,
            filenameShortened: false,
            issue: "invalid_metadata",
            receivedAt: null,
            folder: "inbox",
            unread: true,
            starred: false,
            labelCount: 0,
          })
        : null,
    });
    const ready = sourceFixtureReadySource("Inbox/ready.eml", ISO, EPOCH),
      // This legacy publication is also an HTTP source-journal identity. Keep
      // the application's UUID contract while preserving both complete cases.
      readyJob = `50000000-0000-4000-800${prefix === "alpha" ? "1" : "2"}-000000000001`,
      readyFile = id("ready-source-file"),
      readyPart = id("ready-source-part"),
      readyItem = id("ready-source-item"),
      readyEntry = id("ready-source-entry"),
      normalObject = id("source-normal-object"),
      received = prefix === "alpha",
      folderMapping = received
        ? {
            format: "senlo-source-folder-mapping-v1",
            rules: [{ originFolder: "inbox", from: "inbox", to: "archive" }],
          }
        : undefined;
    add("mail_source_job", {
      id: readyJob,
      organization_id: org,
      mailbox_id: box,
      name: "Ready source publication",
      publication_head_id: readyJob,
      root: json(ready.root),
      folder_mapping: folderMapping === undefined ? null : json(folderMapping),
      state: "source_verified",
      verified_files: 1,
      verified_bytes: ready.raw.length,
      inventory_hash: ready.root.sourceFilesSha256,
      last_path_key: ready.record.sourceKey,
      items_state: "verified",
      verified_items: 1,
      ready_items: 1,
      rejected_items: 0,
      items_hash: ready.root.inventorySha256,
      created_at: ISO,
    });
    expect("mail_source_job", readyJob, {
      folder_mapping: folderMapping === undefined ? null : json(folderMapping),
    });
    // Declarations retain original source binding and exact BLOBs. They grant
    // no mapping/category authority or publication approval, even when declared.
    const mappingSource = {
        kind: "source-v2",
        rootSha256: offlineSourceRootHash(json(ready.root)),
      },
      emptyMapping = { pages: 0, records: 0, bytes: 0, chainSha256: "0".repeat(64) },
      mappingPages = { catalog: [] as Uint8Array[], rules: [] as Uint8Array[] },
      mappingSummary = { catalog: { ...emptyMapping }, rules: { ...emptyMapping } };
    for (const stream of ["catalog", "rules"] as const)
      for (let index = 0; index < 2; index++) {
        const selector = { kind: "source-folder-group", originFolder: "inbox", folder: "inbox" },
          record =
            stream === "catalog"
              ? { ordinal: index, selector, selectorSha256: "e".repeat(64), witness: null }
              : {
                  ordinal: index,
                  selector,
                  when: { originFolder: "inbox", folder: "inbox" },
                  action: {
                    unread: index ? "read" : "preserve",
                    category: {
                      kind: "set",
                      target: {
                        id: category,
                        name: "Exact 雪 \ud800",
                        description: "Opaque retained declaration \\n",
                        color: "sage",
                        definitionSha256: "f".repeat(64),
                      },
                    },
                  },
                };
        const bytes = new Uint8Array(
            sourceFixtureMetadata(
              {
                format: "senlo-import-mapping-page-v1",
                stream,
                index,
                firstOrdinal: index,
                previousSha256: mappingSummary[stream].chainSha256,
                records: [record],
              },
              1048576,
            ),
          ),
          checked = offlineMappingPage(bytes);
        mappingPages[stream].push(bytes);
        mappingSummary[stream] = {
          pages: index + 1,
          records: index + 1,
          bytes: mappingSummary[stream].bytes + bytes.length,
          chainSha256: checked.sha256,
        };
      }
    const mappingRootBytes = new Uint8Array(
        sourceFixtureMetadata(
          {
            format: "senlo-import-mapping-v1",
            encoding: "typed-tree-v1",
            source: mappingSource,
            precedence: "first-match-per-field-v1",
            policy: "mail-import-projection-v1",
            ...mappingSummary,
          },
          16384,
        ),
      ),
      mappingRoot = offlineMappingRoot(mappingRootBytes);
    for (const [stateIndex, state] of ["uploading", "declared", "retired"].entries()) {
      const reviewId = `10000000-0000-4000-800${prefix === "alpha" ? "1" : "2"}-00000000000${stateIndex + 1}`,
        retained = state === "declared" ? 4 : state === "uploading" ? 1 : 0,
        totals = { catalog: { ...emptyMapping }, rules: { ...emptyMapping } };
      let insertedRevision = 0;
      for (const stream of ["catalog", "rules"] as const)
        for (const [index, bytes] of mappingPages[stream].entries()) {
          if (insertedRevision >= retained) continue;
          const checked = offlineMappingPage(bytes);
          insertedRevision++;
          add("import_mapping_page", {
            id: `${reviewId}:${stream}:${index}`,
            organization_id: org,
            review_id: reviewId,
            stream,
            page_index: index,
            bytes,
            sha256: checked.sha256,
            inserted_revision: insertedRevision,
          });
          totals[stream] = {
            pages: index + 1,
            records: index + 1,
            bytes: totals[stream].bytes + bytes.length,
            chainSha256: checked.sha256,
          };
        }
      add("import_mapping_review", {
        id: reviewId,
        organization_id: org,
        source_journal_id: readyJob,
        root: mappingRootBytes,
        root_sha256: mappingRoot.sha256,
        state,
        revision: state === "retired" ? 5 : retained,
        catalog_pages: totals.catalog.pages,
        catalog_records: totals.catalog.records,
        catalog_bytes: totals.catalog.bytes,
        catalog_chain: totals.catalog.chainSha256,
        rules_pages: totals.rules.pages,
        rules_records: totals.rules.records,
        rules_bytes: totals.rules.bytes,
        rules_chain: totals.rules.chainSha256,
        created_at: ISO,
      });
      expect("import_mapping_review", reviewId, {
        state,
        revision: state === "retired" ? 5 : retained,
        root: mappingRootBytes,
        root_sha256: mappingRoot.sha256,
      });
    }
    // Additive UUID source/review identity for a staged private index frame.
    // An empty original file is valid retained evidence for a rejected item;
    // no MIME, provider semantics or recovered verification is manufactured.
    {
      const stagedId = (suffix: number) =>
          `20000000-0000-4000-800${prefix === "alpha" ? "1" : "2"}-00000000000${suffix}`,
        stagedJob = stagedId(1),
        stagedFile = stagedId(2),
        stagedItem = stagedId(3),
        stagedReview = stagedId(4),
        stagedPath = "Recovered/empty.eml",
        stagedKey = sourceFixturePathKey(stagedPath),
        emptyDigest = await digest(new Uint8Array()),
        stagedRecord = {
          ordinal: 0,
          sourceKey: stagedKey,
          filename: stagedPath,
          issue: "missing_content",
          notes: [],
          folder: "inbox",
          originFolder: "inbox",
          receivedAt: null,
          unread: true,
          starred: false,
          labels: [],
          labelCount: 0,
          labelsIncomplete: false,
          metadata: null,
          generatedMetadata: null,
          source: { path: stagedPath, start: 0, end: 0, dialect: null },
          rawSize: 0,
          normalized: null,
          mime: null,
        },
        stagedRecordBytes = new Uint8Array(sourceFixtureMetadata(stagedRecord)),
        stagedRecordHash = await digest(stagedRecordBytes),
        stagedFilesInventory = new SourceFixtureInventory(),
        stagedItemsInventory = new SourceFixtureInventory();
      stagedFilesInventory.add(
        stagedKey,
        await digest(
          sourceFixtureFilePacket({
            path: stagedPath,
            size: 0,
            sha256: emptyDigest,
            chunks: 0,
            lastModified: EPOCH,
          }),
        ),
      );
      stagedItemsInventory.add(stagedKey, stagedRecordHash);
      const stagedSourceRoot = {
          format: "senlo-source-plan-v2",
          source: "eml",
          totalCount: 1,
          readyCount: 0,
          rejectedCount: 1,
          unrecognizedCount: 0,
          sourceFileCount: 1,
          sourceBytes: 0,
          sourceFilesSha256: stagedFilesInventory.digest(),
          inventorySha256: stagedItemsInventory.digest(),
          mboxDialect: null,
          labels: null,
        },
        stagedRootBytes = new Uint8Array(
          sourceFixtureMetadata(
            {
              format: "senlo-import-mapping-v1",
              encoding: "typed-tree-v1",
              source: {
                kind: "source-v2",
                rootSha256: offlineSourceRootHash(json(stagedSourceRoot)),
              },
              precedence: "first-match-per-field-v1",
              policy: "mail-import-projection-v1",
              catalog: emptyMapping,
              rules: emptyMapping,
            },
            16384,
          ),
        ),
        stagedRoot = offlineMappingRoot(stagedRootBytes),
        stagedBinding = {
          organizationId: org,
          reviewId: stagedReview,
          sourceJournalId: stagedJob,
          sourceRootSha256: stagedRoot.root.source.rootSha256,
          mappingRootSha256: stagedRoot.sha256,
        },
        stagedIndex = offlineMappingVerificationIndex(
          new Uint8Array(
            sourceFixtureMetadata(
              {
                format: "senlo-import-mapping-index-v1",
                ...stagedBinding,
                entry: { kind: "group", value: { originFolder: "inbox", folder: "inbox" } },
              },
              1048576,
            ),
          ),
          stagedBinding,
        );
      add("mail_source_job", {
        id: stagedJob,
        organization_id: org,
        mailbox_id: box,
        name: "Staged mapping index source",
        root: json(stagedSourceRoot),
        state: "source_verified",
        verified_files: 1,
        verified_bytes: 0,
        inventory_hash: stagedSourceRoot.sourceFilesSha256,
        last_path_key: stagedKey,
        items_state: "verified",
        verified_items: 1,
        ready_items: 0,
        rejected_items: 1,
        items_hash: stagedSourceRoot.inventorySha256,
        created_at: ISO,
      });
      add("mail_source_file", {
        id: stagedFile,
        organization_id: org,
        job_id: stagedJob,
        ordinal: 0,
        path: json(stagedPath),
        path_key: stagedKey,
        size: 0,
        sha256: emptyDigest,
        last_modified: EPOCH,
        chunks: 0,
        state: "verified",
        verified_chunks: 0,
        hash_state: null,
        reason: null,
        created_at: ISO,
      });
      add("mail_source_item", {
        id: stagedItem,
        organization_id: org,
        job_id: stagedJob,
        ordinal: 0,
        source_key: stagedKey,
        size: stagedRecordBytes.length,
        sha256: stagedRecordHash,
        chunks: json([{ size: stagedRecordBytes.length, sha256: stagedRecordHash }]),
        received_mask: 1,
        state: "verified",
        preview: json({
          filename: stagedPath,
          filenameShortened: false,
          issue: "missing_content",
          receivedAt: null,
          folder: "inbox",
          unread: true,
          starred: false,
          labelCount: 0,
        }),
        source_file_id: stagedFile,
        metadata_file_id: null,
        created_at: ISO,
      });
      addObject(
        `mail-source-item/${stagedItem}/0`,
        stagedRecordBytes,
        "staged-mapping-source-item",
        "application/octet-stream",
      );
      add("import_mapping_review", {
        id: stagedReview,
        organization_id: org,
        source_journal_id: stagedJob,
        root: stagedRootBytes,
        root_sha256: stagedRoot.sha256,
        state: "declared",
        revision: 0,
        verification_state: "pending",
        verification_revision: 0,
        verification_cursor: null,
        catalog_pages: 0,
        catalog_records: 0,
        catalog_bytes: 0,
        catalog_chain: emptyMapping.chainSha256,
        rules_pages: 0,
        rules_records: 0,
        rules_bytes: 0,
        rules_chain: emptyMapping.chainSha256,
        created_at: ISO,
      });
      add("import_mapping_index", {
        id: `${stagedReview}:group:${stagedIndex.key}`,
        organization_id: org,
        review_id: stagedReview,
        kind: stagedIndex.entry.kind,
        data_key: stagedIndex.key,
        ordinal: stagedIndex.ordinal,
        selector_sha256: stagedIndex.selectorSha256,
        field: stagedIndex.field,
        when_origin: stagedIndex.whenOrigin,
        when_folder: stagedIndex.whenFolder,
        category_id: stagedIndex.categoryId,
        category_name: stagedIndex.categoryName,
        category_description: stagedIndex.categoryDescription,
        category_color: stagedIndex.categoryColor,
        bytes: new Uint8Array(stagedIndex.bytes),
        sha256: stagedIndex.sha256,
        inserted_revision: 1,
      });
      expect("import_mapping_review", stagedReview, {
        verification_state: "pending",
        verification_revision: 0,
        verification_cursor: null,
      });
      expect("import_mapping_index", `${stagedReview}:group:${stagedIndex.key}`, {
        bytes: new Uint8Array(stagedIndex.bytes),
        sha256: stagedIndex.sha256,
        inserted_revision: 1,
      });
    }
    add("mail_source_file", {
      id: readyFile,
      organization_id: org,
      job_id: readyJob,
      ordinal: 0,
      path: json(ready.record.filename),
      path_key: ready.record.sourceKey,
      size: ready.raw.length,
      sha256: ready.record.mime.sha256,
      last_modified: EPOCH,
      chunks: 1,
      state: "verified",
      verified_chunks: 1,
      hash_state: null,
      reason: null,
      created_at: ISO,
    });
    add("mail_source_part", {
      id: readyPart,
      organization_id: org,
      file_id: readyFile,
      part_index: 0,
      chunks: json([{ size: ready.raw.length, sha256: ready.record.mime.sha256 }]),
      received_mask: 1,
      created_at: ISO,
    });
    addObject(
      `mail-source/${readyPart}/0`,
      ready.raw,
      "publication-source-chunk",
      "message/rfc822",
    );
    add("mail_source_item", {
      id: readyItem,
      organization_id: org,
      job_id: readyJob,
      ordinal: 0,
      source_key: ready.record.sourceKey,
      size: ready.recordBytes.length,
      sha256: await digest(ready.recordBytes),
      chunks: json([{ size: ready.recordBytes.length, sha256: await digest(ready.recordBytes) }]),
      received_mask: 1,
      state: "verified",
      preview: json({
        filename: ready.record.filename,
        filenameShortened: false,
        issue: null,
        receivedAt: ISO,
        folder: "inbox",
        unread: true,
        starred: false,
        labelCount: 0,
      }),
      source_file_id: readyFile,
      metadata_file_id: null,
      created_at: ISO,
    });
    addObject(
      `mail-source-item/${readyItem}/0`,
      ready.recordBytes,
      "publication-source-record",
      "application/octet-stream",
    );
    add("mail_import_job", {
      id: readyJob,
      organization_id: org,
      mailbox_id: box,
      source_journal_id: readyJob,
      name: "Pending source publication",
      source: "eml",
      expected_count: 1,
      metadata: json({
        format: "senlo-source-publication-v2",
        sourceJournalId: readyJob,
        rootSha256: ready.rootSha256,
        ...(folderMapping === undefined
          ? {}
          : { folderMappingSha256: await digest(sourceFixtureMetadata(folderMapping, 4096)) }),
      }),
      state: "active",
      finish_ordinal: 0,
      finish_hash: null,
      finish_bytes: 0,
      created_at: ISO,
    });
    add("mail_import_entry", {
      id: readyEntry,
      organization_id: org,
      job_id: readyJob,
      source_key: ready.record.sourceKey,
      protocol_version: 3,
      source_record_id: readyItem,
      source_item_id: readyItem,
      source_fingerprint: await digest(ready.recordBytes),
      source_ordinal: 0,
      reply_source_id: null,
      publication_original_id: null,
      publication_attempt: null,
      publication_cursor: 0,
      publication_bytes: 0,
      filename: ready.record.filename,
      sha256: ready.record.mime.sha256,
      size: ready.raw.length,
      metadata: json({
        format: "senlo-source-message-v2",
        sourceItemId: readyItem,
        ordinal: 0,
        id: ready.record.mime.sha256,
        fingerprint: await digest(ready.recordBytes),
        logicalBytes: ready.raw.length,
        descriptor: { size: 1, sha256: await digest(Uint8Array.of(1)) },
        normalized: { size: ready.record.normalized.size, sha256: ready.record.normalized.sha256 },
        attachmentCount: 0,
        sourceText: { size: 2, sha256: await digest(encode("{}")) },
      }),
      folder: folderMapping === undefined ? "inbox" : "archive",
      origin_folder: "inbox",
      received_at: ISO,
      unread: 1,
      starred: 0,
      labels: "[]",
      state: "pending",
      reason: null,
      mail_id: null,
    });
    add("mail_import_object", {
      id: normalObject,
      organization_id: org,
      entry_id: readyEntry,
      role: "source-normalized",
      source_id: "",
      size: ready.normalBytes.length,
      sha256: ready.record.normalized.sha256,
      chunks: json([{ size: ready.normalBytes.length, sha256: ready.record.normalized.sha256 }]),
      received_mask: received ? 1 : 0,
      state: "uploading",
      current_attempt_id: null,
      lease_until: 0,
      created_at: EPOCH,
    });
    if (received)
      addObject(
        `mail-import-v2/chunks/${normalObject}/1`,
        ready.normalBytes,
        "source-normalized",
        "application/octet-stream",
      );
    else
      missingObjects.push({
        key: `mail-import-v2/chunks/${normalObject}/1`,
        table: "mail_import_object",
        id: normalObject,
        reason: "Unconfirmed normalization proof remains missing after recovery",
      });
    expect("mail_import_entry", readyEntry, {
      state: "pending",
      source_item_id: readyItem,
      source_snapshot_verified: 0,
      source_metadata_verified: 0,
      source_spam_verdict: "unknown",
    });
    if (includeAutomation && prefix === "alpha") {
      const filter = id("automation");
      const endpoint = "https://automation.example.test/inbox";
      add("mail_filter", {
        id: filter,
        organization_id: org,
        mailbox_id: box,
        name: "Synthetic automation",
        enabled: 1,
        position: 0,
        revision: 2,
        conditions: json([{ field: "subject", op: "contains", value: "Invoice" }]),
        star: 1,
        endpoint_url: endpoint,
        endpoint_secret: "SYNTHETIC-ENDPOINT-KEY-NOT-USABLE",
        endpoint_secret_generation: 1,
        created_at: EPOCH,
      });
      add("automation_call", {
        id: id("automation-call"),
        organization_id: org,
        filter_id: filter,
        mail_id: id("original"),
        endpoint_digest: await digest(encode(endpoint)),
        state: "pending",
        next_attempt_at: EXPIRES,
        created_at: EPOCH,
        updated_at: EPOCH,
      });
    }
    add("forward_destination", {
      id: id("destination"),
      organization_id: org,
      address: `forward-${prefix}@external.example.test`,
      state: "verified",
      revision: 3,
      token_hash: null,
      expires_at: 0,
      sent_at: EPOCH - 1000,
      verified_at: EPOCH - 900,
      verification_error: null,
      created_at: EPOCH - 1000,
    });
    add("forward_destination", {
      id: id("destination-pending"),
      organization_id: org,
      address: `pending-${prefix}@external.example.test`,
      state: "pending",
      revision: 2,
      token_hash: await digest(encode(`SYNTHETIC-CHALLENGE-${prefix}`)),
      expires_at: EXPIRES,
      sent_at: EPOCH,
      verified_at: null,
      verification_error: "delivery_failed",
      created_at: EPOCH,
    });
    add("forward_rule", {
      id: id("rule"),
      organization_id: org,
      mailbox_id: box,
      destination_id: id("destination"),
      name: "Synthetic rule",
      enabled: 1,
      revision: 5,
      conditions: json({
        fromContains: "",
        toContains: "",
        subjectContains: "",
        bodyContains: "",
      }),
      created_at: EPOCH,
    });
    for (const [name, mailId, state, blocked] of [
      ["blocked", id("spam-trash"), "failed", 1],
      ["unknown", id("original"), "unknown", 0],
    ] as const) {
      add("forward_delivery", {
        id: id(`forward-${name}`),
        organization_id: org,
        mail_id: mailId,
        mailbox_id: box,
        destination_id: id("destination"),
        destination_revision: 3,
        address_snapshot: `forward-${prefix}@external.example.test`,
        envelope_from: address,
        matching_rules: json([{ id: id("rule"), revision: 5 }]),
        state,
        phase: "idle",
        revision: 4,
        attempts: 2,
        next_attempt_at: EPOCH,
        lease_until: 0,
        attempt_token: null,
        provider_message_id: null,
        reason: blocked ? "operator_not_sent" : "provider_timeout",
        spam_blocked: blocked,
        created_at: EPOCH - 100,
        updated_at: EPOCH,
      });
      expect("forward_delivery", id(`forward-${name}`), {
        state,
        spam_blocked: blocked,
        revision: 4,
      });
    }
  }

  // Catalog order is reviewed from all actual FK edges, not hand-waved disables.
  assert.equal(TABLE_ORDER.length, 91);
  assert.deepEqual([...rows.keys()].sort(), [...TABLE_ORDER].sort());
  for (const table of TABLE_ORDER) {
    const count = await t.env.DB.prepare(
      `SELECT count(*) AS count FROM ${quote(table)}`,
    ).first<number>("count");
    assert.equal(count, 0, `Fixture requires empty ${table}`);
    for (const row of rows.get(table)!) {
      const columns = Object.keys(row);
      await t.env.DB.prepare(
        `INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      )
        .bind(
          ...columns.map((column) => {
            const value = row[column]!;
            return value instanceof Uint8Array ? Uint8Array.from(value).buffer : value;
          }),
        )
        .run();
    }
  }
  for (const object of objects)
    await t.env.MAIL_FILES!.put(object.key, new Uint8Array(object.bytes), {
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
    });
  const foreignKeys = await t.env.DB.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(foreignKeys.results, []);
  const snapshotRows = async () =>
    Object.fromEntries(
      await Promise.all(
        TABLE_ORDER.map(
          async (table) =>
            [
              table,
              (
                await t.env.DB.prepare(`SELECT * FROM ${quote(table)} ORDER BY 1`).all<Row>()
              ).results.map((row) =>
                Object.fromEntries(
                  Object.entries(row).map(([key, value]) => [
                    key,
                    value instanceof ArrayBuffer
                      ? new Uint8Array(value)
                      : Array.isArray(value)
                        ? Uint8Array.from(value)
                        : value,
                  ]),
                ),
              ),
            ] as const,
        ),
      ),
    );
  const expectedRows = await snapshotRows();
  const expectedRowids = Object.fromEntries(
    await Promise.all(
      TABLE_ORDER.map(
        async (table) =>
          [
            table,
            (
              await t.env.DB.prepare(
                `SELECT CAST(rowid AS TEXT) AS rowid FROM ${quote(table)} ORDER BY _rowid_`,
              ).all<{ rowid: string }>()
            ).results.map((row) => row.rowid),
          ] as const,
      ),
    ),
  );
  const expectedObjects = await Promise.all(
    objects.map(async (object) => ({ ...object, sha256: await digest(object.bytes) })),
  );
  // Every supplied value is checked independently against SQLite's stored row.
  for (const table of TABLE_ORDER) {
    const pk =
      table === "billing_account"
        ? "organization_id"
        : table === "domain_claim" || table === "domain_purchase_lock"
          ? "name"
          : table === "mail_domain_routing"
            ? "domain_id"
            : "id";
    for (const row of rows.get(table)!) {
      const stored = expectedRows[table]!.find((candidate) => candidate[pk] === row[pk]);
      assert.ok(stored, `Missing seeded ${table}`);
      for (const [column, value] of Object.entries(row))
        assert.deepEqual(stored[column], value, `${table}.${column}`);
    }
  }
  for (const missing of missingObjects)
    assert.equal(await t.env.MAIL_FILES!.get(missing.key), null);
  return {
    tableOrder: TABLE_ORDER,
    expectedRows,
    expectedStates,
    expectedRowids,
    expectedObjects,
    expectedMissingObjects: missingObjects,
    snapshotRows,
    gaps: [
      "Seeding proves storage constraints only; capture, authenticated preflight and fresh restore require separate integration checks.",
      "Synthetic auth tokens/JWKS/provider IDs preserve bytes only; no authentication, grant reuse, federation or provider activation is claimed.",
      "Portable import journal metadata is intentionally opaque, not resumable via the live portable parser; backup must preserve it without interpretation.",
      "No dynamic dev_mailbox, sqlite_sequence or deployment d1_migrations table is seeded; inventory policy must classify operational/system tables separately.",
      "No hosted snapshot consistency, source quiescence, SMTP continuity, encryption/key handling, or activation is established by this fixture.",
    ],
  };
}
