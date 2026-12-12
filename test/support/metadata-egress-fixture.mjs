// Pure source-execution tests: no Worker, container, provider or application runtime.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { SourceTextModule, SyntheticModule, createContext } from "node:vm";
import { HTTPException } from "hono/http-exception";

const repo = process.cwd();
const source = readFileSync(repo + "/src/worker/metadata-egress.ts", "utf8");
let checks = 0;
async function fixture({
  running = false,
  health = async () => new Response("{}"),
  resource = async () => new Response("metadata"),
  idle = async () => {},
  matching = true,
  mode = "live",
  image = "pinned-image",
} = {}) {
  let now = 0;
  const calls = { base: 0, starts: [], idle: [], health: [], post: [], clockWait: 0 };
  const pending = [];
  const entered = deferred();
  const idleEntered = deferred();
  const watchdogs = new Map();
  let timerId = 0;
  class DurableObject {
    constructor(ctx, env) {
      calls.base++;
      this.ctx = ctx;
      this.env = env;
    }
  }
  const container = {
    running,
    images: image ? { base: image } : {},
    start(options) {
      calls.starts.push(options);
      this.running = true;
    },
    async setInactivityTimeout(ms) {
      calls.idle.push(ms);
      idleEntered.resolve();
      await idle(ms);
    },
    getTcpPort(port) {
      assert.equal(port, 8080);
      return {
        fetch: async (input, init) => {
          if (typeof input === "string") {
            calls.health.push({ url: input, init });
            entered.resolve();
            return health(input, init);
          }
          calls.post.push(input);
          return resource(input);
        },
      };
    },
  };
  const env = {
    APP_ENV: "staging",
    SERVICE_MODE: mode,
  };
  const ctx = {
    exports: {
      MetadataEgress: {
        idFromName(name) {
          assert.equal(name, "metadata");
          return { name };
        },
      },
    },
    id: {
      equals(other) {
        assert.equal(other.name, "metadata");
        return matching;
      },
    },
    container,
    blockConcurrencyWhile(work) {
      const result = work();
      pending.push(result);
      return result;
    },
  };
  class Clock extends Date {
    static now() {
      return now;
    }
  }
  const context = createContext({
    Request,
    Response,
    URL,
    AbortController,
    AbortSignal: {
      any: (signals) => AbortSignal.any(signals),
      timeout: () => new AbortController().signal,
    },
    Date: Clock,
    setTimeout(resolve, ms) {
      const id = ++timerId;
      if (ms === 30000) watchdogs.set(id, resolve);
      else {
        calls.clockWait++;
        now += ms;
        queueMicrotask(resolve);
      }
      return id;
    },
    clearTimeout(id) {
      watchdogs.delete(id);
    },
  });
  const base = new SyntheticModule(
    ["DurableObject"],
    function () {
      this.setExport("DurableObject", DurableObject);
    },
    { context },
  );
  const exceptions = new SyntheticModule(
    ["HTTPException"],
    function () {
      this.setExport("HTTPException", HTTPException);
    },
    { context },
  );
  const recovery = new SourceTextModule(
    stripTypeScriptTypes(readFileSync(repo + "/src/worker/recovery-mode.ts", "utf8"), {
      mode: "transform",
    }),
    { context },
  );
  await recovery.link(() => exceptions);
  const module = new SourceTextModule(stripTypeScriptTypes(source, { mode: "transform" }), {
    context,
  });
  await module.link((name) =>
    name === "cloudflare:workers" ? base : name === "./recovery-mode.ts" ? recovery : exceptions,
  );
  await module.evaluate();
  return {
    MetadataEgress: module.namespace.MetadataEgress,
    env,
    ctx,
    container,
    calls,
    pending,
    entered,
    idleEntered,
    HTTPException,
    watchdogCount: () => watchdogs.size,
    fireWatchdogs() {
      assert.ok(watchdogs.size > 0);
      now += 30000;
      for (const fire of watchdogs.values()) fire();
    },
  };
}
const request = (signal) =>
  new Request("http://metadata.internal/resource", { method: "POST", body: "{}", signal });
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

for (const mode of ["recovery", "", "invalid"]) {
  const f = await fixture({ mode });
  assert.throws(
    () => new f.MetadataEgress(f.ctx, f.env),
    (e) => e instanceof f.HTTPException && e.status === 503,
  );
  assert.equal(f.calls.base, 0);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.idle.length, 0);
  checks++;
}
{
  const f = await fixture({ matching: false });
  assert.throws(
    () => new f.MetadataEgress(f.ctx, f.env),
    (e) => e.status === 503,
  );
  assert.equal(f.calls.base, 0);
  assert.equal(f.calls.starts.length, 0);
  checks++;
}
{
  const f = await fixture();
  const instance = new f.MetadataEgress(f.ctx, f.env);
  assert.equal((await instance.fetch(request())).status, 200);
  assert.equal(f.calls.starts.length, 1);
  const options = f.calls.starts[0];
  assert.equal(options.image, "pinned-image");
  assert.equal(options.instance, "lite");
  assert.equal(options.enableInternet, true);
  assert.deepEqual(Object.keys(options).sort(), ["enableInternet", "env", "image", "instance"]);
  assert.deepEqual(Object.keys(options.env), ["CIMD_LOCAL_FIXTURE"]);
  assert.equal(options.env.CIMD_LOCAL_FIXTURE, "false");
  assert.deepEqual(f.calls.idle, [300000]);
  assert.equal(f.calls.post.length, 1);
  checks++;
  assert.equal(f.watchdogCount(), 0);
}
{
  const held = deferred();
  const f = await fixture({ health: () => held.promise });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const first = instance.fetch(request());
  const second = instance.fetch(request());
  await f.entered.promise;
  assert.equal(f.calls.starts.length, 1);
  assert.equal(f.calls.health.length, 1);
  held.resolve(new Response("{}"));
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal(f.calls.post.length, 2);
  assert.equal(f.calls.starts.length, 1);
  checks++;
}
{
  const held = deferred();
  const controller = new AbortController();
  const f = await fixture({ health: () => held.promise });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const result = instance.fetch(request(controller.signal));
  await f.entered.promise;
  controller.abort();
  held.resolve(new Response("{}"));
  assert.equal((await result).status, 503);
  assert.equal(f.calls.post.length, 0);
  checks++;
}
{
  const held = deferred();
  const f = await fixture({ health: () => held.promise });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const result = instance.fetch(request());
  await f.entered.promise;
  f.env.SERVICE_MODE = "recovery";
  held.resolve(new Response("{}"));
  assert.equal((await result).status, 503);
  assert.equal(f.calls.post.length, 0);
  checks++;
}
{
  const f = await fixture({
    health: async () => {
      throw new Error("not ready");
    },
  });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  assert.equal((await instance.fetch(request())).status, 503);
  assert.equal(f.calls.starts.length, 1);
  assert.equal(f.calls.post.length, 0);
  assert.equal(f.calls.health.length, 120);
  assert.equal(f.calls.clockWait, 120);
  checks++;
}
{
  const f = await fixture({ running: true });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  await Promise.all(f.pending);
  assert.deepEqual(f.calls.idle, [300000]);
  assert.equal((await instance.fetch(request())).status, 200);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.post.length, 1);
  checks++;
}
{
  const f = await fixture({ image: null });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  assert.equal((await instance.fetch(request())).status, 503);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.post.length, 0);
  checks++;
  assert.equal(f.watchdogCount(), 0);
}
{
  const f = await fixture();
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await instance.fetch(request(controller.signal))).status, 503);
  assert.equal(f.calls.starts.length, 0);
  assert.equal((await instance.fetch(new Request("http://metadata.internal/other"))).status, 404);
  assert.equal(f.calls.starts.length, 0);
  checks++;
}
{
  const f = await fixture({
    resource: async () => {
      throw new Error("held response lost");
    },
  });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  assert.equal((await instance.fetch(request())).status, 503);
  assert.equal(f.calls.post.length, 1);
  assert.equal(f.calls.starts.length, 1);
  checks++;
}
{
  const held = deferred();
  const f = await fixture({ idle: () => held.promise });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const result = instance.fetch(request());
  await f.idleEntered.promise;
  assert.equal(f.calls.health.length, 0);
  f.fireWatchdogs();
  assert.equal((await result).status, 503);
  assert.equal(f.watchdogCount(), 0);
  held.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.health.length, 0);
  assert.equal(f.calls.post.length, 0);
  checks++;
}
{
  const held = deferred();
  const f = await fixture({ health: () => held.promise });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const result = instance.fetch(request());
  await f.entered.promise;
  f.fireWatchdogs();
  assert.equal((await result).status, 503);
  assert.equal(f.watchdogCount(), 0);
  assert.equal(f.calls.health[0].init.signal.aborted, true);
  let cancelled = 0;
  held.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 0);
  assert.equal(f.calls.post.length, 0);
  assert.equal(f.calls.health.length, 1);
  checks++;
}
{
  const held = deferred();
  const cancelling = deferred();
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelling.resolve();
        return held.promise;
      },
    }),
  );
  const f = await fixture({ health: async () => response });
  const instance = new f.MetadataEgress(f.ctx, f.env);
  const result = instance.fetch(request());
  await cancelling.promise;
  f.fireWatchdogs();
  assert.equal((await result).status, 503);
  assert.equal(f.watchdogCount(), 0);
  held.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.post.length, 0);
  assert.equal(f.calls.health.length, 1);
  checks++;
}
{
  const held = deferred();
  const f = await fixture({ running: true, idle: () => held.promise });
  new f.MetadataEgress(f.ctx, f.env);
  await f.idleEntered.promise;
  f.fireWatchdogs();
  await assert.rejects(f.pending[0]);
  assert.equal(f.watchdogCount(), 0);
  held.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.health.length, 0);
  assert.equal(f.calls.post.length, 0);
  checks++;
}
process.stdout.write(
  JSON.stringify({
    pureChecks: checks,
    passed: checks,
    realContainerStarts: 0,
    providerWrites: 0,
  }) + "\n",
);
