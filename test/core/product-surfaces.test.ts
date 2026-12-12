import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { visibleIntegrations } from "../../src/core/integrations/catalog.ts";
import { IntegrationsModel, type IntegrationContext } from "../../src/core/models/integrations.ts";
import { BETA_SURFACES, productSurfaces, routeVisible } from "../../src/core/product-surfaces.ts";

const hiddenRoutes = [
  "/app/billing",
  "/app/integrations",
  "/app/notion",
  "/app/tasks",
  "/app/chat",
  "/app/drive",
  "/accept-invitation/:id",
  "/accept-address/:id",
  "/app/team",
  "/pricing",
  "/terms",
  "/privacy",
  "/acceptable-use",
];

test("the single-owner build hides billing, domain purchase, Notion, SSO, AI chat, Drive, invitations, people, the public site, account self-service and extra workspaces", () => {
  const beta = productSurfaces();
  assert.deepEqual(beta, BETA_SURFACES);
  assert.ok(Object.values(beta).every((shown) => !shown));
  for (const path of hiddenRoutes) assert.equal(routeVisible(path, beta), false, path);
  for (const path of ["/app", "/sign-in", "/sign-up", "/account-security"])
    assert.equal(routeVisible(path, beta), true, path);
  assert.deepEqual(visibleIntegrations(beta), []);
});

test("revealing hidden surfaces restores every route and catalog app", () => {
  const all = productSurfaces(true);
  for (const path of hiddenRoutes) assert.equal(routeVisible(path, all), true, path);
  assert.deepEqual(
    visibleIntegrations(all).map((entry) => entry.id),
    ["notion"],
  );
  // Team opens with either way of adding people (ADR 0252).
  assert.equal(routeVisible("/app/team", { ...BETA_SURFACES, invitations: true }), true);
  assert.equal(routeVisible("/app/team", { ...BETA_SURFACES, people: true }), true);
  // The integrations hub follows Notion, its only app.
  assert.equal(routeVisible("/app/integrations", { ...BETA_SURFACES, notion: true }), true);
});

test("hidden apps read no provider settings and supply no navigation, tabs, actions or suggestions", async () => {
  const requests: string[] = [];
  const context = signal<IntegrationContext | null>(null);
  const model = new IntegrationsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url) => {
        requests.push(new URL(String(url)).pathname);
        return Response.json({ layout: null });
      },
    }),
    context,
    { read: () => null },
    visibleIntegrations(productSurfaces()),
  );
  context.value = {
    userId: "owner",
    verified: true,
    organizationId: "workspace",
    storageKey: "owner:workspace",
    authorityKey: "owner:workspace:1",
  };
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await model.refresh();
  assert.deepEqual(model.entries.value, []);
  assert.deepEqual(model.navigation.value, []);
  assert.deepEqual(model.mailActions.value, []);
  assert.deepEqual(model.workTabs.value, []);
  assert.deepEqual(model.suggestionCapabilities.value, {
    task: false,
    taskDueDate: false,
    calendar: false,
  });
  assert.equal(
    requests.some((path) => path.includes("notion")),
    false,
  );
  model[Symbol.dispose]();
});
