import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import type { ApiClient } from "../../src/core/api/client.ts";
import { acceptCategorySuggestion } from "../../src/core/contracts/mail.ts";
import { CategorySuggestionsModel } from "../../src/core/models/category-suggestions.ts";
import type { MailModel } from "../../src/core/models/mail.ts";

test("adding a suggestion keeps its notice after the fresh mail load leaves and regains the workspace", async () => {
  const readyContext = signal<string | null>("org-1");
  const mail = {
    readyContext,
    reloadCategories: async () => {},
    // A fresh load drops the ready context while it reads, like the real mail model.
    load: async () => {
      readyContext.value = null;
      await Promise.resolve();
      readyContext.value = "org-1";
    },
  } as unknown as MailModel;
  const api = {
    call: async (endpoint: unknown) =>
      endpoint === acceptCategorySuggestion
        ? { category: { name: "Newsletters" }, assigned: 2 }
        : { suggestions: [] },
  } as unknown as ApiClient;
  const model = new CategorySuggestionsModel(api, mail);
  assert.equal(await model.accept("newsletters"), true);
  assert.equal(model.notice.value, "Added Newsletters and filed 2 messages there.");
});
