// The data class of every stored column (docs/suite-security.md#data-classes).
// A table names its default class and lists the columns above or below it.
// `test/worker/data-classes.test.ts` fails when a table or column is added
// without a declaration, or when a name looks more sensitive than its class.
//
// R2 object prefixes are declared in `objectClasses` below.
//
// P0 public · P1 operational · P2 identifiers · P3 content · P4 secrets
// (never stored in plaintext) · P5 zero-access (ciphertext only; none yet).

export type DataClass = "P0" | "P1" | "P2" | "P3" | "P4" | "P5";
export interface TableClasses {
  default: DataClass;
  columns?: Record<string, DataClass>;
}

const P1 = (columns?: Record<string, DataClass>): TableClasses => ({ default: "P1", columns });

export const dataClasses: Record<string, TableClasses> = {
  // Better Auth identity, sessions and OAuth provider storage.
  user: P1({ email_verified: "P1", name: "P2", email: "P2", image: "P2" }),
  session: P1({ token: "P4", ip_address: "P2", user_agent: "P2" }),
  account: P1({
    account_id: "P2",
    access_token: "P4",
    refresh_token: "P4",
    id_token: "P4",
    password: "P4",
  }),
  verification: P1({ identifier: "P2", value: "P4" }),
  jwks: P1({ public_key: "P0", private_key: "P4" }),
  organization: P1({ name: "P2", slug: "P2", logo: "P2", metadata: "P3" }),
  member: P1(),
  invitation: P1({ email: "P2" }),
  sso_provider: P1({ issuer: "P2", oidc_config: "P4", saml_config: "P4", domain: "P2" }),
  oauth_client: P1({
    client_secret: "P4",
    name: "P2",
    uri: "P2",
    icon: "P2",
    contacts: "P2",
    tos: "P2",
    policy: "P2",
    software_statement: "P3",
    redirect_uris: "P2",
    post_logout_redirect_uris: "P2",
    backchannel_logout_uri: "P2",
    jwks: "P0",
    jwks_uri: "P2",
    metadata: "P3",
  }),
  oauth_client_assertion: P1(),
  oauth_client_resource: P1({ metadata: "P3" }),
  oauth_consent: P1(),
  oauth_access_token: P1({ token: "P4", confirmation: "P4" }),
  oauth_refresh_token: P1({ token: "P4", confirmation: "P4", rotation_replay_response: "P4" }),
  oauth_resource: P1({ name: "P2", custom_claims: "P3", metadata: "P3" }),

  // Account protection.
  account_security: P1(),
  account_security_environment: P1(),
  batch_guard: P1(),
  account_session_protection: P1(),
  account_factor: P1({
    secret: "P4",
    recovery_codes: "P4",
    pending_secret: "P4",
    pending_recovery_codes: "P4",
  }),
  account_action_proof: P1(),
  account_passkey: P1({ credential_id: "P2", public_key: "P2", name: "P2" }),

  // Billing and domains.
  billing_account: P1({ polar_customer_id: "P2" }),
  webhook_event: P1(),
  domain_claim: P1({ name: "P2" }),
  domain_purchase_lock: P1({ name: "P2" }),
  domain_order: P1({ registrant_contact: "P2" }),
  mail_domain: P1({ name: "P2", nameservers: "P2" }),
  mail_domain_routing: P1(),
  public_address_reservation: P1({ address: "P2" }),
  public_send_usage: P1(),

  // Mail.
  // The signature and the automatic reply are text the person wrote (ADRs 0231, 0232).
  mailbox: P1({
    address: "P2",
    name: "P2",
    signature: "P3",
    auto_reply_subject: "P3",
    auto_reply_body: "P3",
  }),
  // One automatic reply per sender and window; the sender is a keyed digest (ADR 0232).
  mail_auto_reply: P1(),
  mail: P1({
    sender: "P2",
    recipient: "P2",
    envelope_to: "P2",
    envelope_from: "P2",
    cc: "P2",
    bcc: "P2",
    header_to: "P2",
    reply_to: "P2",
    rfc_message_id: "P2",
    in_reply_to: "P2",
    references: "P2",
    headers_known: "P3",
    sender_name: "P2",
    subject: "P3",
    body: "P3",
    message_id: "P2",
  }),
  mail_attachment: P1({ filename: "P3", content_id: "P2" }),
  mail_category: P1({ name: "P3", description: "P3" }),
  mail_original: P1({ metadata: "P3", labels: "P3" }),
  mail_draft_creation: P1(),
  mail_send_attempt: P1({ rfc_message_id: "P2", snapshot: "P3" }),
  mail_extraction: P1({ source_subject: "P3", source_body: "P3", evidence: "P3" }),
  mail_extraction_budget: P1(),
  mail_classification_budget: P1(),
  mail_sender_rule: P1({ sender: "P2" }),
  attachment_sweep: P1(),
  agent_draft_operation: P1({ intent: "P3" }),

  // Forwarding.
  forward_destination: P1({ address: "P2" }),
  forward_rule: P1({ name: "P3", conditions: "P3", invoice_condition: "P3" }),
  forward_delivery: P1({ address_snapshot: "P2", envelope_from: "P2" }),
  // Filters hold sender addresses and words from mail (ADR 0233).
  mail_filter: P1({
    name: "P3",
    conditions: "P3",
    // The address may carry a token in its path or query (ADR 0251).
    endpoint_url: "P3",
    endpoint_secret: "P4",
    // A counter, but it names the secret; the credential rule keys on names.
    endpoint_secret_generation: "P4",
  }),
  automation_call: P1(),

  // Import, source journals and mappings.
  mail_import_job: P1({ name: "P3", source: "P3", metadata: "P3" }),
  mail_import_entry: P1({
    filename: "P3",
    metadata: "P3",
    folder: "P3",
    origin_folder: "P3",
    labels: "P3",
  }),
  mail_import_file: P1(),
  mail_import_object: P1(),
  mail_import_object_attempt: P1(),
  mail_source_job: P1({ name: "P3", root: "P3", folder_mapping: "P3" }),
  mail_source_file: P1({ path: "P3" }),
  mail_source_item: P1({ preview: "P3" }),
  mail_source_part: P1(),
  import_mapping_review: P1({ root: "P3" }),
  import_mapping_page: P1(),
  import_mapping_index: P1({
    when_origin: "P3",
    when_folder: "P3",
    category_name: "P3",
    category_description: "P3",
  }),
  source_mapping_execution: P1({ projection: "P3" }),
  source_mapping_publication_fence: P1({ binding: "P3" }),

  // Calendar.
  calendar_event: P1({ title: "P3", location: "P3", attendees: "P3", ical_uid: "P2" }),
  calendar_event_creation: P1({ input: "P3" }),
  // Reminder offsets, due instants and per-person reminder choices (ADR 0239).
  calendar_event_reminder: P1(),
  calendar: P1({ name: "P3" }),
  calendar_hidden: P1(),
  calendar_feed: P1({ token_hash: "P4" }),
  calendar_reminder_setting: P1(),
  // Invited people and the iCalendar identity of invitations (ADR 0240, 0241).
  calendar_event_attendee: P1({ email: "P2", name: "P2" }),
  calendar_event_meeting: P1({
    uid: "P2",
    organizer_email: "P2",
    organizer_name: "P2",
    self_email: "P2",
  }),

  // Notion and workspace layout.
  notion_connection: P1({
    workspace_name: "P2",
    access_ciphertext: "P4",
    refresh_ciphertext: "P4",
  }),
  notion_oauth_state: P1(),
  notion_mapping: P1({ data_source_name: "P3", fields: "P3" }),
  notion_task: P1({ reference: "P3" }),
  notion_task_attempt: P1({ payload: "P3" }),
  integration_layout: P1(),

  // Stored-file encryption.
  workspace_object_key: P1({ wrapped_key: "P4" }),

  // Accepted terms versions (ADR 0153).
  terms_acceptance: P1(),

  // Operator suspensions and sending stops; reasons are operator notes (ADR 0154).
  operator_restriction: P1({ subject_id: "P2", reason: "P2", lift_reason: "P2" }),

  // Stored-file keys awaiting delayed deletion (ADR 0157).
  object_purge: P1(),

  // Identifier-only erasure journal outbox (ADR 0157).
  erasure_outbox: P1(),

  // Drive files and folders; names and declared types are user content (docs/drive.md).
  drive_item: P1({ name: "P3", type: "P3" }),
  drive_version: P1(),

  // Workspace switch for AI processing of mail (ADR 0176).
  workspace_ai_setting: P1(),
  // AI chat token counts only; prompts and replies are never stored (docs/ai-chat.md).
  chat_usage: P1(),

  // New-mail notification subscriptions (ADR 0223). The endpoint is a per-browser
  // capability address and the keys only encrypt to that browser: never logged,
  // and none of them sends anything without the VAPID private key (a Worker secret).
  push_subscription: P1({ endpoint: "P2", p256dh: "P2", auth: "P2" }),

  // Addresses given on a workspace's domain; the invitee email and names are personal (ADR 0190).
  address_grant: P1({ address: "P2", name: "P2", email: "P2" }),
};

// R2 object key prefixes in MAIL_FILES. Test buckets refuse writes outside them
// (test/support/d1.ts), so a new prefix needs a declaration first.
export const objectClasses: Record<string, DataClass> = {
  "originals/": "P3",
  "attachments/": "P3",
  "mail-import-v2/chunks/": "P3",
  "mail-import-v2/sealed/": "P3",
  "mail-source/": "P3",
  "mail-source-item/": "P3",
  "source-mapping-execution/": "P3",
  "drive/": "P3",
  // Cached sanitised HTML of one message (mail-html.ts); purged 31 days after its last render.
  "mail-html/": "P3",
  // Development-only captured provider calls.
  "dev/notion-captured/": "P3",
};
export function objectClassOf(key: string): DataClass | undefined {
  const prefix = Object.keys(objectClasses).find((item) => key.startsWith(item));
  return prefix === undefined ? undefined : objectClasses[prefix];
}

const order: DataClass[] = ["P0", "P1", "P2", "P3", "P4", "P5"];
export function dataClassOf(table: string, column: string): DataClass | undefined {
  const entry = dataClasses[table];
  return entry && (entry.columns?.[column] ?? entry.default);
}
export function atLeast(value: DataClass, floor: DataClass) {
  return order.indexOf(value) >= order.indexOf(floor);
}
