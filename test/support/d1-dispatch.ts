/** A D1Database for a test Miniflare instance whose statements execute inside
 * workerd with one request each (ADR 0093).
 *
 * Miniflare's Node proxy makes `prepare()` and `bind()` synchronous runtime
 * round trips. These statements stay local until they run; then one
 * asynchronous dispatch prepares, binds and executes them against the same real
 * D1 binding, so concurrent awaits still interleave as they do with the proxy.
 * Requests must carry the instance's random secret: Miniflare's entry listens
 * on loopback, and no other local process may reach the database through it. */
import { randomBytes } from "node:crypto";

const SECRET_HEADER = "x-senlo-d1-dispatch";

/** Worker module serving D1 dispatch for a fixture with `DB` and
 * `D1_DISPATCH_SECRET` bindings. Every other request gets 503. */
export const D1_DISPATCH_WORKER = `function same(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
function decode(value) {
  if (value && typeof value === "object" && Array.isArray(value.$array))
    return Object.assign(new Array(value.$length), Object.fromEntries(value.$array));
  if (value && typeof value === "object" && !Array.isArray(value) && typeof value.$bytes === "string")
    return Uint8Array.from(atob(value.$bytes), (c) => c.charCodeAt(0));
  return value;
}
function statement(db, { sql, params }) {
  const prepared = db.prepare(sql);
  return params.length ? prepared.bind(...params.map(decode)) : prepared;
}
async function execute(db, { mode, option, statements }) {
  if (mode === "batch") return db.batch(statements.map((input) => statement(db, input)));
  if (mode === "exec") return db.exec(option);
  const prepared = statement(db, statements[0]);
  if (mode === "first") return option === null ? prepared.first() : prepared.first(option);
  if (mode === "raw") return prepared.raw(option ?? undefined);
  if (mode === "all") return prepared.all();
  return prepared.run();
}
export default {
  async fetch(request, env) {
    if (request.method !== "POST" || !same(request.headers.get("${SECRET_HEADER}"), env.D1_DISPATCH_SECRET))
      return new Response(null, { status: 503 });
    try {
      return Response.json({ value: (await execute(env.DB, await request.json())) ?? null });
    } catch (error) {
      return Response.json({ error: { message: String(error?.message ?? error), cause: error?.cause?.message ?? null } });
    }
  },
};`;

type Mode = "first" | "raw" | "all" | "run" | "batch" | "exec";
interface StatementInput {
  sql: string;
  params: unknown[];
}
interface Dispatcher {
  dispatchFetch(
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ): Promise<{ status: number; json(): Promise<unknown> }>;
}

/** A fresh secret, passed to the worker as its `D1_DISPATCH_SECRET` binding. */
export function d1DispatchSecret() {
  return randomBytes(32).toString("hex");
}

// workerd stringifies values in UTC.
function workerdString(value: unknown) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return String(value);
  const [weekday, day, month, year, time] = value.toUTCString().replace(",", "").split(" ");
  return `${weekday} ${month} ${day} ${year} ${time} GMT+0000 (Coordinated Universal Time)`;
}
// Matches the synchronous bind() refusals of the D1 binding.
function assertBindable(value: unknown) {
  const type = typeof value;
  if (
    Array.isArray(value) &&
    !value.every((byte) => typeof byte === "number" && byte >= 0 && byte < 256)
  ) {
    const message = `Type 'object' not supported for value '${workerdString(value)}'`;
    throw new Error(`D1_TYPE_ERROR: ${message}`, { cause: new Error(message) });
  }
  if (
    type === "undefined" ||
    type === "bigint" ||
    type === "symbol" ||
    type === "function" ||
    (type === "object" &&
      value !== null &&
      !(value instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(value) &&
      !Array.isArray(value))
  )
    throw new Error(
      `D1_TYPE_ERROR: Type '${type}' not supported for value '${workerdString(value)}'`,
    );
}
function encode(value: unknown) {
  // Snapshot at bind(), preserving sparse holes accepted by the native binder.
  // Native D1, rather than the JSON transport, must reject those at execution.
  if (Array.isArray(value))
    return {
      $length: value.length,
      $array: Object.entries(value).filter(([index]) => /^(0|[1-9]\d*)$/.test(index)),
    };
  if (value instanceof ArrayBuffer) return { $bytes: Buffer.from(value).toString("base64") };
  if (ArrayBuffer.isView(value))
    return {
      $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64"),
    };
  return value;
}

export function dispatchD1(runtime: Dispatcher, secret: string): D1Database {
  async function call(mode: Mode, statements: StatementInput[], option: unknown = null) {
    const response = await runtime.dispatchFetch("http://d1.dispatch/", {
      method: "POST",
      headers: { [SECRET_HEADER]: secret },
      body: JSON.stringify({ mode, option, statements }),
    });
    if (response.status !== 200) throw new Error("d1_dispatch_unavailable");
    const reply = (await response.json()) as {
      value?: unknown;
      error?: { message: string; cause: string | null };
    };
    if (reply.error)
      throw new Error(
        reply.error.message,
        reply.error.cause === null ? undefined : { cause: new Error(reply.error.cause) },
      );
    return reply.value;
  }
  class DispatchStatement {
    constructor(readonly input: StatementInput) {}
    bind(...params: unknown[]) {
      params.forEach(assertBindable);
      return new DispatchStatement({ sql: this.input.sql, params: params.map(encode) });
    }
    first(column?: string) {
      return call("first", [this.input], column ?? null);
    }
    raw(options?: { columnNames?: boolean }) {
      return call("raw", [this.input], options ?? null);
    }
    all() {
      return call("all", [this.input]);
    }
    run() {
      return call("run", [this.input]);
    }
  }
  const database = {
    prepare: (sql: string) => new DispatchStatement({ sql, params: [] }),
    batch: async (statements: DispatchStatement[]) => {
      if (!statements.every((statement) => statement instanceof DispatchStatement))
        throw new TypeError("d1_dispatch_foreign_statement");
      return call(
        "batch",
        statements.map((statement) => statement.input),
      );
    },
    exec: (sql: string) => call("exec", [], sql),
    dump: () => Promise.reject(new Error("d1_dispatch_unsupported")),
    withSession: () => database,
  };
  return database as unknown as D1Database;
}
