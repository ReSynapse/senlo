import assert from "node:assert/strict";
import { after, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { D1_DISPATCH_WORKER, d1DispatchSecret, dispatchD1 } from "../support/d1-dispatch.ts";

const secret = d1DispatchSecret();
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: D1_DISPATCH_WORKER,
    compatibilityDate: "2026-09-30",
    bindings: { D1_DISPATCH_SECRET: secret },
    d1Databases: { DB: "d1-dispatch-test" },
  }),
);
after(() => mf.dispose());
const dispatched = dispatchD1(mf, secret);
const proxied = (await mf.getD1Database("DB")) as unknown as D1Database;

async function outcome(run: () => unknown) {
  try {
    return { value: await run() };
  } catch (error) {
    const failure = error as Error & { cause?: Error };
    return { error: failure.message, cause: failure.cause?.message };
  }
}

test("results, refusals and errors match the proxied binding", async () => {
  await proxied.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, data BLOB)");
  await dispatched
    .prepare("INSERT INTO item (name, data) VALUES (?, ?)")
    .bind("é\u0000x", new Uint8Array([0, 1, 255]))
    .run();
  const cases: [string, (db: D1Database) => unknown][] = [
    ["first", (db) => db.prepare("SELECT * FROM item").first()],
    ["first column", (db) => db.prepare("SELECT name FROM item").first("name")],
    ["first empty", (db) => db.prepare("SELECT * FROM item WHERE id = ?").bind(9).first()],
    ["all", async (db) => (await db.prepare("SELECT id, data FROM item").all()).results],
    ["raw", (db) => db.prepare("SELECT id, name FROM item").raw({ columnNames: true })],
    [
      "typed binds",
      (db) => db.prepare("SELECT typeof(?) a, ? b, typeof(?) c").bind(1.5, null, "x").first(),
    ],
    [
      "batch",
      async (db) =>
        (await db.batch([db.prepare("SELECT 1 one"), db.prepare("SELECT ? two").bind(2)])).map(
          (result) => result.results,
        ),
    ],
    ["missing column", (db) => db.prepare("SELECT 1 a").first("zz")],
    ["syntax", (db) => db.prepare("SELEC").first()],
    ["arity", (db) => db.prepare("SELECT ?, ?").bind(1).first()],
    ["constraint", (db) => db.prepare("INSERT INTO item (id) VALUES (1)").run()],
  ];
  for (const [name, run] of cases)
    assert.deepEqual(await outcome(() => run(dispatched)), await outcome(() => run(proxied)), name);
  for (const value of [undefined, 1n, {}, new Date(0)])
    assert.throws(
      () => dispatched.prepare("SELECT ?").bind(value),
      (error: Error) => {
        assert.throws(() => proxied.prepare("SELECT ?").bind(value), { message: error.message });
        return error.message.startsWith("D1_TYPE_ERROR");
      },
    );
});

test("statements stay asynchronous so concurrent work interleaves", async () => {
  const order: string[] = [];
  const pending = dispatched.prepare("SELECT 1 a").first();
  assert.ok(pending instanceof Promise);
  order.push("dispatched");
  await Promise.all([
    pending.then(() => order.push("first")),
    Promise.resolve().then(() => order.push("microtask")),
  ]);
  assert.deepEqual(order, ["dispatched", "microtask", "first"]);
});
