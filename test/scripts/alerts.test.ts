import assert from "node:assert/strict";
import { test } from "node:test";
import {
  automationBody,
  desiredPolicies,
  planAutomations,
  planPolicies,
  policyBody,
  type AlertOptions,
  type Policy,
} from "../../scripts/operator/alerts.ts";

const options: AlertOptions = {
  worker: "mailbox-production",
  host: "example.net",
  email: "owner@example.test",
  afterOccurrences: 1,
  regressionSeconds: 86_400,
  budgetUsd: 25,
};

test("a fresh account plans every owned policy and no deletions", () => {
  const steps = planPolicies([], options);
  assert.deepEqual(
    steps.map((step) => step.action),
    ["create-policy", "create-policy", "create-policy", "create-policy"],
  );
  const issues = steps[0]!.action === "create-policy" ? steps[0]!.policy : undefined;
  assert.deepEqual(policyBody(issues!), {
    name: "mailbox-production: Workers Issues",
    alert_type: "workers_observability_real_time_issue",
    enabled: true,
    description: issues!.description,
    mechanisms: { email: [{ id: "owner@example.test" }] },
  });
});

test("rerunning keeps matching policies, updates drifted ones and reuses a budget alert", () => {
  const existing: Policy[] = desiredPolicies(options).map((policy, index) => ({
    ...policy,
    id: `p${index}`,
  }));
  existing[1] = { ...existing[1]!, mechanisms: { email: [{ id: "old@example.test" }] } };
  // An account-wide budget alert already emails the owner.
  existing.pop();
  existing.push({
    id: "budget",
    name: "Billing Budget Alert",
    alert_type: "billing_budget_alert",
    enabled: true,
    mechanisms: { email: [{ id: "owner@example.test" }] },
    filters: { total_spend_dollars: ["25"] },
  });
  assert.deepEqual(
    planPolicies(existing, options).map((step) => [step.action, "id" in step ? step.id : ""]),
    [
      ["keep-policy", "p0"],
      ["update-policy", "p1"],
      ["keep-policy", "p2"],
      ["keep-policy", "budget"],
    ],
  );
});

test("Issues automations email new and returning issues for this Worker only", () => {
  const steps = planAutomations(
    [
      {
        id: "a1",
        name: "mailbox-production-new-issue",
        enabled: true,
        ansPolicyId: "issues",
        service: "mailbox-production",
        threshold: 1,
      },
      // Another project's automation is never touched.
      { id: "other", name: "other-project", enabled: true, ansPolicyId: "x", service: null },
    ],
    options,
    "issues",
  );
  assert.deepEqual(
    steps.map((step) => step.action),
    ["keep-automation", "create-automation"],
  );
  const created = steps[1]!.action === "create-automation" ? steps[1]!.automation : undefined;
  assert.deepEqual(automationBody(created!), {
    name: "mailbox-production-regression",
    enabled: true,
    policyId: "issues",
    service: "mailbox-production",
    afterInactivitySeconds: 86_400,
  });
});
