/**
 * Owner alerting for a hosted environment (ADR 0168). Idempotent: it reads the
 * account's Notification policies and Issues automations, then creates or
 * updates only the ones it owns (matched by name). Without --apply it only
 * prints the plan; it never deletes anything.
 *
 *   npm run alerts -- --env production --email <owner inbox>            # plan
 *   npm run alerts -- --env production --email <owner inbox> --apply    # write
 *
 * Options: --after-occurrences N (default 1), --regression-hours H (default 24),
 * --budget-usd D (default 25), --health-check (zone on Pro or higher only).
 * The address comes from the command line, never from the repository.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { jsonCommand } from "../json-command.mjs";

export interface Policy {
  id?: string;
  name: string;
  alert_type: string;
  enabled: boolean;
  description?: string;
  mechanisms: { email?: { id: string }[]; webhooks?: { id: string }[] };
  filters?: Record<string, string[]>;
}
export interface Automation {
  id?: string;
  name: string;
  enabled: boolean;
  ansPolicyId?: string;
  policyId?: string;
  service: string | null;
  triggerType?: string;
  threshold?: number | null;
  inactivitySeconds?: number | null;
}
export interface AlertOptions {
  worker: string;
  host: string;
  email: string;
  afterOccurrences: number;
  regressionSeconds: number;
  budgetUsd: number;
}

/** The policies this script owns, named after the Worker. */
export function desiredPolicies(options: AlertOptions): Policy[] {
  const email = { email: [{ id: options.email }] };
  const name = (what: string) => `${options.worker}: ${what}`;
  return [
    {
      name: name("Workers Issues"),
      alert_type: "workers_observability_real_time_issue",
      enabled: true,
      description:
        "New or returning Workers Issues: uncaught errors, 5xx and error logs, including ops.health.* self-check problems.",
      mechanisms: email,
    },
    {
      name: name("Cloudflare incidents"),
      alert_type: "incident_alert",
      enabled: true,
      description:
        "Major and critical Cloudflare incidents (Workers, D1, R2 and Email Routing run on these).",
      mechanisms: email,
      filters: { incident_impact: ["INCIDENT_IMPACT_MAJOR", "INCIDENT_IMPACT_CRITICAL"] },
    },
    {
      name: name("Abuse reports"),
      alert_type: "abuse_report_alert",
      enabled: true,
      description: "Abuse reports filed against the account.",
      mechanisms: email,
    },
    {
      name: name("Billing budget"),
      alert_type: "billing_budget_alert",
      enabled: true,
      description: "Usage charges reached the monthly budget.",
      mechanisms: email,
      filters: { total_spend_dollars: [String(options.budgetUsd)] },
    },
  ];
}
export function desiredAutomations(options: AlertOptions, issuesPolicyId: string): Automation[] {
  return [
    {
      name: `${options.worker}-new-issue`,
      enabled: true,
      policyId: issuesPolicyId,
      service: options.worker,
      threshold: options.afterOccurrences,
    },
    {
      name: `${options.worker}-regression`,
      enabled: true,
      policyId: issuesPolicyId,
      service: options.worker,
      inactivitySeconds: options.regressionSeconds,
    },
  ];
}

const sameEmail = (a: Policy, b: Policy) =>
  JSON.stringify((a.mechanisms.email ?? []).map((m) => m.id).sort()) ===
  JSON.stringify((b.mechanisms.email ?? []).map((m) => m.id).sort());
const sameFilters = (a: Policy, b: Policy) =>
  JSON.stringify(a.filters ?? {}) === JSON.stringify(b.filters ?? {});

export type Step =
  | { action: "create-policy"; policy: Policy }
  | { action: "update-policy"; id: string; policy: Policy }
  | { action: "keep-policy"; id: string; name: string }
  | { action: "create-automation"; automation: Automation }
  | { action: "keep-automation"; id: string; name: string }
  | { action: "update-automation"; id: string; automation: Automation };

/** Compares desired with existing state. Automations need the Issues policy's
 * ID, so a first run creates the policy and plans automations on the next pass. */
export function planPolicies(existing: Policy[], options: AlertOptions): Step[] {
  return desiredPolicies(options).map((policy): Step => {
    const found = existing.find((item) => item.name === policy.name);
    // An account-wide budget alert that already reaches this inbox is enough.
    const budget =
      policy.alert_type === "billing_budget_alert" &&
      existing.find(
        (item) =>
          item.alert_type === policy.alert_type &&
          item.enabled &&
          (item.mechanisms.email ?? []).some((m) => m.id === options.email),
      );
    if (!found && budget) return { action: "keep-policy", id: budget.id!, name: budget.name };
    if (!found) return { action: "create-policy", policy };
    if (
      found.alert_type === policy.alert_type &&
      found.enabled === policy.enabled &&
      sameEmail(found, policy) &&
      sameFilters(found, policy)
    )
      return { action: "keep-policy", id: found.id!, name: policy.name };
    return { action: "update-policy", id: found.id!, policy };
  });
}
export function planAutomations(
  existing: Automation[],
  options: AlertOptions,
  issuesPolicyId: string,
): Step[] {
  return desiredAutomations(options, issuesPolicyId).map((automation): Step => {
    const found = existing.find((item) => item.name === automation.name);
    if (!found) return { action: "create-automation", automation };
    const same =
      (found.ansPolicyId ?? found.policyId) === issuesPolicyId &&
      found.service === automation.service &&
      found.enabled &&
      (automation.threshold === undefined || found.threshold === automation.threshold) &&
      (automation.inactivitySeconds === undefined ||
        found.inactivitySeconds === automation.inactivitySeconds);
    return same
      ? { action: "keep-automation", id: found.id!, name: automation.name }
      : { action: "update-automation", id: found.id!, automation };
  });
}

/** API request bodies, exactly as `cf … --body` sends them. */
export function policyBody(policy: Policy) {
  const { id: _, ...body } = policy;
  return body;
}
export function automationBody(automation: Automation) {
  return {
    name: automation.name,
    enabled: automation.enabled,
    policyId: automation.policyId,
    service: automation.service,
    ...(automation.threshold !== undefined ? { afterOccurrences: automation.threshold } : {}),
    ...(automation.inactivitySeconds !== undefined
      ? { afterInactivitySeconds: automation.inactivitySeconds }
      : {}),
  };
}

const cf = (...args: string[]) => jsonCommand("npx", ["--no-install", "cf", ...args]);
function list<T>(value: unknown, key?: string): T[] {
  const inner =
    key && value && typeof value === "object" ? (value as Record<string, unknown>)[key] : value;
  if (!Array.isArray(inner)) throw new Error("Unexpected cf output; nothing was changed.");
  return inner as T[];
}

async function main() {
  const { values } = parseArgs({
    options: {
      env: { type: "string" },
      email: { type: "string" },
      apply: { type: "boolean", default: false },
      "after-occurrences": { type: "string", default: "1" },
      "regression-hours": { type: "string", default: "24" },
      "budget-usd": { type: "string", default: "25" },
      "health-check": { type: "boolean", default: false },
    },
  });
  const product = JSON.parse(readFileSync("product.json", "utf8")) as {
    name: string;
    environments: Record<string, { url?: string }>;
  };
  const environment = values.env;
  const url =
    environment && environment !== "development" ? product.environments[environment]?.url : "";
  if (!url) throw new Error("Choose a hosted --env with a url in product.json.");
  if (!values.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email))
    throw new Error("Give --email: the owner's alert inbox.");
  const options: AlertOptions = {
    worker: `${product.name}-${environment}`,
    host: new URL(url).hostname,
    email: values.email,
    afterOccurrences: Number(values["after-occurrences"]),
    regressionSeconds: Number(values["regression-hours"]) * 3600,
    budgetUsd: Number(values["budget-usd"]),
  };
  if (
    ![options.afterOccurrences, options.regressionSeconds, options.budgetUsd].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    throw new Error("Counts, hours and budget must be positive whole numbers.");
  const apply = values.apply;
  const say = (line: string) => process.stdout.write(`${apply ? "" : "[plan] "}${line}\n`);

  let policies = list<Policy>(await cf("alerting", "policies", "list"));
  for (const step of planPolicies(policies, options)) {
    if (step.action === "keep-policy") say(`keep policy "${step.name}"`);
    if (step.action === "create-policy") {
      say(`create policy "${step.policy.name}" (${step.policy.alert_type})`);
      if (apply)
        await cf(
          "alerting",
          "policies",
          "create",
          "--body",
          JSON.stringify(policyBody(step.policy)),
        );
    }
    if (step.action === "update-policy") {
      say(`update policy "${step.policy.name}"`);
      if (apply)
        await cf(
          "alerting",
          "policies",
          "update",
          step.id,
          "--body",
          JSON.stringify(policyBody(step.policy)),
        );
    }
  }
  if (apply) policies = list<Policy>(await cf("alerting", "policies", "list"));
  const issues = policies.find((p) => p.name === desiredPolicies(options)[0]!.name);
  if (!issues?.id) say("Issues automations wait for the Workers Issues policy (run with --apply).");
  else {
    const automations = list<Automation>(
      await cf("observability", "issues", "automations", "list"),
      "automations",
    );
    for (const step of planAutomations(automations, options, issues.id)) {
      if (step.action === "keep-automation") say(`keep automation "${step.name}"`);
      if (step.action === "create-automation") {
        say(`create automation "${step.automation.name}"`);
        if (apply)
          await cf(
            "observability",
            "issues",
            "automations",
            "create",
            "--body",
            JSON.stringify(automationBody(step.automation)),
          );
      }
      if (step.action === "update-automation") {
        say(`update automation "${step.automation.name}"`);
        if (apply)
          await cf(
            "observability",
            "issues",
            "automations",
            "update",
            step.id,
            "--body",
            JSON.stringify(automationBody(step.automation)),
          );
      }
    }
  }
  if (values["health-check"]) {
    // Standalone Health Checks need a zone on Pro or higher (ADR 0168).
    const name = `${options.worker}-healthz`;
    const checks = list<{ id: string; name: string }>(
      await cf("healthchecks", "list", "--zone", options.host),
    );
    const check = checks.find((item) => item.name === name);
    if (check) say(`keep health check "${name}"`);
    else {
      say(`create health check "${name}" on https://${options.host}/healthz`);
      if (apply)
        await cf(
          "healthchecks",
          "create",
          "--zone",
          options.host,
          "--name",
          name,
          "--address",
          options.host,
          "--type",
          "HTTPS",
          "--http-config-path",
          "/healthz",
          "--http-config-method",
          "GET",
          "--http-config-expected-codes",
          "200",
          "--http-config-expected-body",
          '"status":"ok"',
          "--interval",
          "60",
          "--consecutive-fails",
          "2",
          "--description",
          "senlo uptime",
        );
    }
    const policyName = `${options.worker}: Uptime`;
    if (policies.some((p) => p.name === policyName)) say(`keep policy "${policyName}"`);
    else {
      say(`create policy "${policyName}" (health_check_status_notification)`);
      if (apply)
        await cf(
          "alerting",
          "policies",
          "create",
          "--body",
          JSON.stringify({
            name: policyName,
            alert_type: "health_check_status_notification",
            enabled: true,
            mechanisms: { email: [{ id: options.email }] },
            filters: { status: ["Unhealthy", "Healthy"] },
          }),
        );
    }
  }
  if (!apply) say("Nothing was written. Re-run with --apply.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
