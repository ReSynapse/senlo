import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DOCUMENT_HEADERS } from "../../src/worker/landing.ts";
import { createTestApp } from "../support/app.ts";

/** A static asset server holding the given paths, recording what it was asked for. */
function assets(files: Record<string, string>) {
  const asked: string[] = [];
  const fetcher = {
    async fetch(input: RequestInfo | URL) {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      asked.push(pathname);
      const body = files[pathname];
      return body === undefined
        ? new Response("not found", { status: 404 })
        : new Response(body, { headers: { "content-type": "text/html", etag: '"v1"' } });
    },
    connect() {
      throw new Error("not used");
    },
  } as unknown as Fetcher;
  return { fetcher, asked };
}

test("/ serves the prerendered landing page with the document headers", async () => {
  const { fetcher, asked } = assets({ "/landing": "<h1>Landing</h1>", "/": "<div id=app>" });
  const t = await createTestApp({ ASSETS: fetcher });
  try {
    const response = await t.request("/?ref=friend");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<h1>Landing</h1>");
    assert.deepEqual(asked, ["/landing"]);
    assert.equal(response.headers.get("etag"), '"v1"');
    for (const [name, value] of Object.entries(DOCUMENT_HEADERS))
      assert.equal(response.headers.get(name), value, name);
  } finally {
    await t.dispose();
  }
});

test("/ falls back to the app shell when the build has no landing page", async () => {
  const { fetcher, asked } = assets({ "/": "<div id=app>" });
  const t = await createTestApp({ ASSETS: fetcher });
  try {
    const response = await t.request("/");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<div id=app>");
    assert.deepEqual(asked, ["/landing", "/"]);
  } finally {
    await t.dispose();
  }
});

test("the Worker's document headers match public/_headers for every page", () => {
  const block = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8")
    .split(/\n(?=\S)/)
    .find((section) => section.startsWith("/*\n"));
  assert.ok(block, "public/_headers has a /* block");
  const headers = Object.fromEntries(
    block
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]),
  );
  assert.deepEqual(headers, DOCUMENT_HEADERS);
});
