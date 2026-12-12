import type { ComponentChildren } from "preact";
import { formatStorageBytes, SERVICE_POLICY } from "../../../core/contracts/service-policy.ts";

const env = import.meta.env;

/** Build-time operator identity from product.json (ADR 0143). Empty values
 * render neutral wording; the pages never show a placeholder. */
export const legalIdentity = {
  operator: env.VITE_LEGAL_OPERATOR?.trim() ?? "",
  contactEmail: env.VITE_LEGAL_CONTACT_EMAIL?.trim() ?? "",
  effectiveDate: env.VITE_LEGAL_EFFECTIVE_DATE?.trim() ?? "",
};

export const PRODUCT = env.VITE_PRODUCT_NAME;
export const operatorName = legalIdentity.operator || "the operator of this service";

/** The enforced numbers every policy page quotes. */
export const policy = {
  storage: formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes),
  trashDays: SERVICE_POLICY.trashRetentionDays,
  spamDays: SERVICE_POLICY.spamRetentionDays,
  driveTrashDays: SERVICE_POLICY.driveTrashRetentionDays,
  sessionDays: SERVICE_POLICY.expiredSessionRetentionDays,
  invitationDays: SERVICE_POLICY.closedInvitationRetentionDays,
  sendRecordDays: SERVICE_POLICY.deletedMailSendRecordRetentionDays,
  autoReplyDays: SERVICE_POLICY.autoReplyWindowDays,
  backupDays: SERVICE_POLICY.backupRetentionDays,
  logDays: SERVICE_POLICY.diagnosticLogRetentionDays,
};

export function Contact({ subject }: { subject?: string }) {
  const email = legalIdentity.contactEmail;
  if (!email) return <>the operator of this service</>;
  const href = `mailto:${email}${subject ? `?subject=${encodeURIComponent(subject)}` : ""}`;
  return (
    <a href={href} class="text-accent underline">
      {email}
    </a>
  );
}

export function LegalPage({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ComponentChildren;
}) {
  return (
    <article class="mx-auto flex max-w-2xl flex-col gap-8">
      <header>
        <h1 class="text-3xl font-semibold">{title}</h1>
        {legalIdentity.effectiveDate && (
          <p class="mt-2 text-sm text-muted">Effective {legalIdentity.effectiveDate}</p>
        )}
        <p class="mt-4 text-muted">{summary}</p>
      </header>
      {children}
      <nav aria-label="Policies" class="flex flex-wrap gap-4 border-t border-line pt-6 text-sm">
        <a href="/terms" class="text-accent underline">
          Terms of Service
        </a>
        <a href="/privacy" class="text-accent underline">
          Privacy Policy
        </a>
        <a href="/acceptable-use" class="text-accent underline">
          Acceptable Use Policy
        </a>
      </nav>
    </article>
  );
}

export function Section({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="flex flex-col gap-3">
      <h2 class="text-xl font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Bullets({ items }: { items: ComponentChildren[] }) {
  return (
    <ul class="flex list-disc flex-col gap-2 pl-5">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}
