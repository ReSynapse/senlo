// Tophat: walk real user journeys in a real browser against the real Worker,
// and leave evidence a reviewer (human or agent) can read without re-running.
//
//   npm run tophat                          every flow, against a dev server it starts
//   npm run tophat -- mail-actions          one flow
//   npm run tophat -- --hidden-surfaces     show beta-hidden surfaces on the local server
//   npm run tophat -- --base-url https://mail.example.org
//   npm run tophat -- --device "iPhone 15" --headed
//   npm run tophat -- --without-native-temporal   the polyfill path Safari takes
//   npm run tophat -- --shard 2/3           the second of three disjoint slices (CI)
//   npm run tophat -- --flow-file tophat/flows/mail-actions.ts    only these default flows (CI)
//   npm run tophat -- --evidence failures   screenshots and traces only for failed steps (CI)
//
// Output: work/tophat/<timestamp>/report.md (start here), report.json,
// <flow>/NN-step.png, <flow>/NN-step.aria.yml, <flow>/trace.zip, server.log, and
// reach.json: the client source modules each flow loaded, for CI flow selection.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium, devices, type Browser, type BrowserContextOptions } from "@playwright/test";
import { waitForStableNetwork } from "./lib/network-readiness.ts";
import { runFlows, shardFlows } from "./lib/run-flows.ts";
import type { Flow } from "./lib/flow.ts";

interface StepResult {
  name: string;
  ok: boolean;
  ms: number;
  screenshot?: string;
  aria?: string;
  error?: string;
}

interface FlowResult {
  name: string;
  description: string;
  ok: boolean;
  steps: StepResult[];
  problems: string[];
  notes: string[];
  trace: string | null;
  /** Repository files the browser loaded from the dev server (src/...). */
  modules: string[];
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "base-url": { type: "string" },
    device: { type: "string" },
    headed: { type: "boolean", default: false },
    "fail-fast": { type: "boolean", default: false },
    shard: { type: "string" },
    "flow-file": { type: "string", multiple: true },
    evidence: { type: "string", default: "all" },
    out: { type: "string" },
    "public-signup": { type: "boolean", default: false },
    "hidden-surfaces": { type: "boolean", default: false },
    "captured-notion": { type: "boolean", default: false },
    "captured-chat": { type: "boolean", default: false },
    "without-native-temporal": { type: "boolean", default: false },
  },
});

if (values["public-signup"] && values["base-url"])
  throw new Error("Public signup preview requires an isolated local dev server.");
if (values["public-signup"]) process.env.SENLO_PUBLIC_SIGNUP_PREVIEW = "1";

if (values["captured-notion"] && values["base-url"]) {
  throw new Error("Captured Notion walkthroughs require an isolated local dev server.");
}
if (values["captured-notion"]) process.env.SENLO_CAPTURED_NOTION = "1";
if (values["captured-chat"] && values["base-url"])
  throw new Error("Captured AI chat walkthroughs require an isolated local dev server.");
if (values["captured-chat"]) process.env.SENLO_CAPTURED_CHAT = "1";

// Notion and AI chat previews need the surfaces the friends beta hides (ADR 0164).
// Only the local development server can reveal them.
const revealHidden =
  values["hidden-surfaces"] || values["captured-notion"] || values["captured-chat"];
if (
  revealHidden &&
  values["base-url"] &&
  !["localhost", "127.0.0.1"].includes(new URL(values["base-url"]).hostname)
)
  throw new Error("Hidden surface previews require a local dev server.");
if (revealHidden) process.env.SENLO_REVEAL_HIDDEN_SURFACES = "1";

if (!["all", "failures"].includes(values.evidence ?? "all"))
  throw new Error(`--evidence must be "all" or "failures", got "${values.evidence}"`);
// CI uploads no reports, so it skips passing steps' screenshots and every trace.
const failureEvidenceOnly = values.evidence === "failures";

if (values.device && !devices[values.device]) {
  console.error(
    `Unknown --device "${values.device}". Use a Playwright device name such as "iPhone 15" or "Pixel 7".`,
  );
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = values.out ?? join("work", "tophat", stamp);
mkdirSync(outDir, { recursive: true });

/** Repository path of each default flow's file; selection and reach use it. */
const flowFiles = new Map<Flow, string>();

async function loadFlows(): Promise<Flow[]> {
  const dir = join(import.meta.dirname, "flows");
  const files = readdirSync(dir)
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        (file !== "factory-preview.ts" || positionals.includes("factory-preview")),
    )
    .sort();
  const flows: Flow[] = [];
  for (const file of files) {
    const module = (await import(pathToFileURL(join(dir, file)).href)) as { default: Flow };
    flows.push(module.default);
    flowFiles.set(module.default, `tophat/flows/${file}`);
  }
  if (values["captured-notion"]) {
    const module = await import("./captured/notion-tasks.ts");
    flows.push(module.default);
    const invoice = await import("./captured/notion-invoice-facts.ts");
    flows.push(invoice.default);
  }
  if (values["captured-chat"]) {
    const module = await import("./captured/ai-chat.ts");
    flows.push(module.default);
  }
  const unknown = positionals.filter((name) => !flows.some((flow) => flow.name === name));
  if (unknown.length) {
    throw new Error(
      `Unknown flow(s): ${unknown.join(", ")}. Available: ${flows.map((f) => f.name).join(", ")}`,
    );
  }
  let chosen = positionals.length ? flows.filter((flow) => positionals.includes(flow.name)) : flows;
  // CI names the default flows a change can reach; opt-in flows stay out.
  const only = values["flow-file"];
  if (only) chosen = chosen.filter((flow) => only.includes(flowFiles.get(flow) ?? ""));
  return values.shard ? shardFlows(chosen, values.shard, { allowEmpty: Boolean(only) }) : chosen;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 5173));
    });
  });
}

async function run(command: string, args: string[], env = process.env) {
  const child = spawn(command, args, { stdio: "inherit", env });
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  if (code !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
}

/** Starts `cf dev` on a free port after applying local migrations. */
// Held from spawn onward so a failed health check, an exception or Ctrl-C
// still stops the detached `cf dev` process group.
let spawnedServer: ChildProcess | undefined;

function stopServer() {
  if (!spawnedServer?.pid) return;
  try {
    process.kill(-spawnedServer.pid, "SIGTERM");
  } catch {
    // Already stopped.
  }
  spawnedServer = undefined;
}

// A flow's stray promise (say, a route handler that throws after its step) fails
// that flow instead of killing the walk and losing every report written after it.
let runningFlowProblems: string[] | undefined;
process.on("unhandledRejection", (error) => {
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  if (runningFlowProblems) return void runningFlowProblems.push(`unhandled rejection: ${message}`);
  console.error(error);
  stopServer();
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopServer();
    process.exit(130);
  });
}

async function startDevServer(): Promise<{
  baseUrl: string;
  server: ChildProcess;
  serverLog: string;
  localStateDir: string;
}> {
  const localState = join(".cloudflare", "tophat", `${stamp}-${randomBytes(4).toString("hex")}`);
  const localEnv = { ...process.env, SENLO_LOCAL_STATE_DIR: localState };
  await run("npm", ["run", "--silent", "db:migrate"], localEnv);
  await run("npm", ["run", "--silent", "security:init-local"], localEnv);
  const port = await freePort();
  const serverLog = join(outDir, "server.log");
  const log = createWriteStream(serverLog);
  const server = spawn("npx", ["--no-install", "cf", "dev"], {
    env: { ...localEnv, PORT: String(port), NPM_CONFIG_LOGLEVEL: "error" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnedServer = server;
  server.stdout?.pipe(log);
  server.stderr?.pipe(log);
  const baseUrl = `http://localhost:${port}`;
  // A heavily loaded host may need longer; SENLO_TOPHAT_STARTUP_MS raises the 60 s default.
  const startupMs = Number(process.env.SENLO_TOPHAT_STARTUP_MS) || 60_000;
  const deadline = Date.now() + startupMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`cf dev exited early; see ${serverLog}`);
    try {
      if ((await fetch(`${baseUrl}/healthz`)).ok)
        return { baseUrl, server, serverLog, localStateDir: localState };
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(
    `cf dev did not become healthy within ${Math.round(startupMs / 1000)}s; see ${serverLog}`,
  );
}

function slug(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

async function runFlow(browser: Browser, flow: Flow, baseUrl: string): Promise<FlowResult> {
  const flowDir = join(outDir, flow.name);
  mkdirSync(flowDir, { recursive: true });
  // The browser runs in UTC, like CI and the Worker's dev fixtures, so "today"
  // and "tomorrow" mean the same day on every machine and on both sides.
  const contextOptions: BrowserContextOptions = values.device
    ? { ...devices[values.device], baseURL: baseUrl, timezoneId: "UTC" }
    : { viewport: { width: 1280, height: 800 }, baseURL: baseUrl, timezoneId: "UTC" };
  if (!values["base-url"] || ["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname)) {
    // Independent local journeys simulate independent edge clients. Keep the
    // real limiter enabled without sharing one "local" bucket across flows/reruns.
    // This includes a local production-build preview passed as --base-url.
    const address = randomBytes(3);
    contextOptions.extraHTTPHeaders = {
      "cf-connecting-ip": `198.${18 + (address[0]! % 2)}.${address[1]}.${address[2]}`,
    };
  }
  const context = await browser.newContext(contextOptions);
  // Vite serves each client source file at its repository path, so the requests
  // name every module, stylesheet and asset this journey loaded.
  const modules = new Set<string>();
  const appOrigin = new URL(baseUrl).origin;
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== appOrigin) return;
    const path = decodeURIComponent(url.pathname);
    if (/^\/src\/[^?#]+\.[a-z0-9]+$/i.test(path) && !path.includes(".."))
      modules.add(path.slice(1));
  });
  // Chromium ships Temporal; Safari does not. Removing it makes the client load
  // the polyfill (src/web/lib/temporal.ts) as Safari does.
  if (values["without-native-temporal"])
    await context.addInitScript(() => {
      delete (globalThis as { Temporal?: unknown }).Temporal;
    });
  // The simulated client address is for the app's limiter only. Cloudflare's
  // edge refuses client-sent cf-connecting-ip (403), e.g. for Turnstile.
  if (contextOptions.extraHTTPHeaders) {
    await context.route(
      (url) => url.origin !== appOrigin,
      (route) => {
        const headers = { ...route.request().headers() };
        delete headers["cf-connecting-ip"];
        return route.continue({ headers });
      },
    );
  }
  // Send goes out at once unless a flow picks an undo window itself (ADR 0218);
  // the held-send flows choose one in the composer.
  await context.addInitScript(() => {
    try {
      if (localStorage.getItem("senlo:undo-send:v1") === null)
        localStorage.setItem("senlo:undo-send:v1", "0");
    } catch {
      /* Opaque origins have no storage. */
    }
  });
  const tracing = flow.trace !== false && !failureEvidenceOnly;
  if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  const problems: string[] = [];
  runningFlowProblems = problems;
  const notes: string[] = [];
  const steps: StepResult[] = [];
  const expectedConsole = flow.expected?.console ?? [];
  const expectedResponses = flow.expected?.responses ?? [];

  // The sandboxed mail document (src/worker/mail-html.ts) must refuse every
  // script, including the trace snapshotter, and every remote load. Those
  // refusals are its acceptance, not product errors; flows assert them directly.
  const mailDocument = /\/api\/mail\/[^/]+\/html(\?images=show)?$/;
  const refusedInMailDocument = (text: string, source: string) =>
    (mailDocument.test(source) || mailDocument.test(text.match(/in '([^']+)'/)?.[1] ?? "")) &&
    /Blocked script execution|violates the following Content Security Policy/.test(text);
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (refusedInMailDocument(message.text(), message.location().url)) return;
    // Match on text plus source URL: Chromium's "Failed to load resource" text
    // omits the URL, and a bare status pattern would hide unrelated failures.
    const text = `${message.text()} (${message.location().url})`;
    if (!expectedConsole.some((pattern) => pattern.test(text))) {
      problems.push(`console error: ${text}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`uncaught page error: ${error.message}`));
  page.on("requestfailed", (request) => {
    const failure = request.failure()?.errorText ?? "failed";
    // Navigations abort in-flight requests; that is not a product problem.
    const refused = failure === "csp" && mailDocument.test(request.frame().url());
    if (failure !== "net::ERR_ABORTED" && !refused)
      problems.push(
        `request failed: ${request.method()} ${new URL(request.url()).pathname} (${failure})`,
      );
  });
  page.on("response", (response) => {
    const status = response.status();
    if (status < 400) return;
    const path = new URL(response.url()).pathname;
    const allowed = expectedResponses.some(
      (rule) => rule.status === status && rule.path.test(path),
    );
    if (!allowed) problems.push(`HTTP ${status}: ${response.request().method()} ${path}`);
  });

  let counter = 0;
  let ok = true;
  try {
    await flow.run({
      page,
      baseUrl,
      note: (text) => notes.push(text),
      async mailbox(to, template, options = {}) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const response = await page.request.get(
            `${baseUrl}/api/dev/mailbox?to=${encodeURIComponent(to)}`,
          );
          if (response.status() === 404) {
            throw new Error("The dev mailbox is only available against local `cf dev`.");
          }
          const { messages } = (await response.json()) as {
            messages: { subject: string; text: string; template: string }[];
          };
          const message = messages.find((item) => !template || item.template === template);
          const link = message?.text.match(/https?:\/\/\S+/)?.[0];
          if (message && (link || options.requireLink === false))
            return {
              subject: message.subject,
              text: message.text,
              link: link || "",
            };
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(`No ${template ?? ""} email for ${to} within 10 s.`);
      },
      uniqueEmail: (label = "user") =>
        `tophat+${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.test`,
      async step(name, action) {
        counter += 1;
        const base = `${String(counter).padStart(2, "0")}-${slug(name)}`;
        const started = Date.now();
        const result: StepResult = { name, ok: true, ms: 0 };
        try {
          await action();
        } catch (error) {
          result.ok = false;
          result.error =
            error instanceof Error
              ? error.message.split("\n").slice(0, 6).join("\n")
              : String(error);
        }
        result.ms = Date.now() - started;
        if (result.ok && failureEvidenceOnly) {
          steps.push(result);
          return;
        }
        try {
          await page.screenshot({
            path: join(flowDir, `${base}.png`),
            fullPage: true,
          });
          result.screenshot = join(flow.name, `${base}.png`);
          writeFileSync(
            join(flowDir, `${base}.aria.yml`),
            await page.locator("body").ariaSnapshot(),
          );
          result.aria = join(flow.name, `${base}.aria.yml`);
        } catch {
          // Evidence capture must not mask the step's own outcome.
        }
        steps.push(result);
        if (!result.ok) throw new Error(`Step failed: ${name}`);
      },
    });
  } catch (error) {
    ok = false;
    if (!steps.some((step) => !step.ok))
      problems.push(`flow error: ${error instanceof Error ? error.message : String(error)}`);
  }
  const trace = tracing ? join(flow.name, "trace.zip") : null;
  if (trace) await context.tracing.stop({ path: join(outDir, trace) });
  else if (failureEvidenceOnly)
    notes.push("Evidence for failed steps only (--evidence failures); no trace.");
  else
    notes.push(
      "Trace disabled for this secret-bearing security ceremony. Screenshots and accessibility snapshots are captured only after secret material is cleared; failed secret-bearing steps show a blank page.",
    );
  await context.close();
  // Let rejections from the closed context's handlers land on this flow.
  await new Promise((resolve) => setTimeout(resolve, 0));
  runningFlowProblems = undefined;
  return {
    name: flow.name,
    description: flow.description,
    ok: ok && problems.length === 0,
    steps,
    problems,
    notes,
    trace,
    modules: [...modules].sort(),
  };
}

/** `cf dev` prints log objects with util.inspect, so error records read `level: 'error'`. */
function countServerErrors(text: string) {
  return (text.match(/level: 'error'/g) ?? []).length;
}

function report(
  results: FlowResult[],
  baseUrl: string,
  serverLog?: string,
  serverErrors = 0,
  skipped: string[] = [],
) {
  const lines = [
    `# Tophat report`,
    ``,
    `- Target: ${baseUrl}${serverLog ? " (local `cf dev`, started by tophat)" : ""}`,
    // Device presets emulate viewport, touch and user agent; the engine is always Chromium.
    `- Browser: Chromium, ${values.device ? `emulating ${values.device}` : "desktop 1280x800"}`,
    `- Result: ${results.every((r) => r.ok) && serverErrors === 0 ? "PASS" : "FAIL"}`,
    ...(values.shard
      ? [`- Shard: ${values.shard} of the walk; other shards report separately`]
      : []),
    `- Flows: ${results.length} completed, ${skipped.length} not run`,
    ...(skipped.length ? [`- Not run after first failure: ${skipped.join(", ")}`] : []),
    serverLog
      ? `- Server error-level log records: ${serverErrors} (see server.log)`
      : `- Server logs: not captured for a remote target`,
    ``,
    `Each step links a full-page screenshot and an accessibility snapshot (.aria.yml).`,
    `Open a trace with \`npx playwright show-trace <flow>/trace.zip\`.`,
    ``,
  ];
  for (const result of results) {
    lines.push(`## ${result.ok ? "PASS" : "FAIL"} — ${result.name}`, ``, result.description, ``);
    for (const [index, step] of result.steps.entries()) {
      lines.push(
        `${index + 1}. ${step.ok ? "✅" : "❌"} ${step.name} (${step.ms} ms) — [screenshot](${step.screenshot ?? "#"}) · [aria](${step.aria ?? "#"})`,
      );
      if (step.error)
        lines.push("", "   ```", ...step.error.split("\n").map((line) => `   ${line}`), "   ```");
    }
    if (result.problems.length) {
      lines.push(``, `Problems:`, ...result.problems.map((problem) => `- ${problem}`));
    }
    if (result.notes.length) lines.push(``, `Notes:`, ...result.notes.map((note) => `- ${note}`));
    lines.push(
      ``,
      result.trace
        ? `Trace: \`${result.trace}\``
        : failureEvidenceOnly
          ? "Trace: not recorded (--evidence failures)."
          : "Trace: disabled for secret-bearing security ceremony.",
      ``,
    );
  }
  return lines.join("\n");
}

const flows = await loadFlows();
if (!flows.length && values["flow-file"]) {
  // A CI shard whose selected flows are all opt-in walks nothing.
  writeFileSync(
    join(outDir, "report.md"),
    "# Tophat report\n\n- Result: PASS\n- Flows: none selected\n",
  );
  writeFileSync(join(outDir, "reach.json"), JSON.stringify({ ran: [], skipped: [] }));
  console.log("tophat: no selected default flows in this shard");
  process.exit(0);
}
let devServer: Awaited<ReturnType<typeof startDevServer>> | undefined;
let exitCode = 0;
try {
  const baseUrl = values["base-url"] ?? (devServer = await startDevServer()).baseUrl;
  if (devServer)
    for (const flow of flows) {
      if (!flow.prepareLocal) continue;
      await flow.prepareLocal(baseUrl, {
        localStateDir: devServer.localStateDir,
      });
      console.log(`tophat: local ${flow.name} service ready before browser launch`);
    }
  if (devServer && flows.some((flow) => flow.prepareLocal)) {
    await waitForStableNetwork();
    console.log("tophat: local host network addresses stable before browser launch");
  }
  const browser = await chromium.launch({ headless: !values.headed });
  let results: FlowResult[] = [];
  let skipped: string[] = [];
  try {
    ({ results, skipped } = await runFlows(
      flows,
      async (flow) => {
        process.stdout.write(`tophat: ${flow.name} … `);
        const result = await runFlow(browser, flow, baseUrl);
        if (devServer && flow.prepareLocal)
          result.notes.unshift(
            "Local service readiness and bounded host-address stability completed before Chromium launch. The browser journey uses the warm service; first container startup is a separate local prerequisite. No failed requests are retried or ignored.",
          );
        console.log(result.ok ? "pass" : "FAIL");
        // CI keeps no report, so the log carries why a flow failed (synthetic local data only).
        if (!result.ok) {
          for (const step of result.steps.filter((entry) => !entry.ok))
            console.log(
              [`  ✗ ${step.name}`, ...(step.error ?? "").split("\n").slice(0, 12)].join("\n    "),
            );
          for (const problem of result.problems.slice(0, 10)) console.log(`  problem: ${problem}`);
        }
        return result;
      },
      values["fail-fast"],
    ));
  } finally {
    await browser.close();
  }
  // Give the dev server a moment to flush logs for the last requests.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const serverErrors = devServer ? countServerErrors(readFileSync(devServer.serverLog, "utf8")) : 0;
  const markdown = report(results, baseUrl, devServer?.serverLog, serverErrors, skipped);
  writeFileSync(join(outDir, "report.md"), markdown);
  writeFileSync(
    join(outDir, "report.json"),
    JSON.stringify(
      { baseUrl, serverErrors, complete: skipped.length === 0, skipped, results },
      null,
      2,
    ),
  );
  // Only default flows have a file; hidden and captured walks never select CI work.
  const fileOf = (name: string) => flowFiles.get(flows.find((flow) => flow.name === name)!);
  writeFileSync(
    join(outDir, "reach.json"),
    JSON.stringify(
      {
        ran: results.flatMap((result) => {
          const file = fileOf(result.name);
          return file ? [{ file, ok: result.ok, modules: result.modules }] : [];
        }),
        skipped: skipped.flatMap((name) => fileOf(name) ?? []),
      },
      null,
      2,
    ),
  );
  console.log(`\nReport: ${join(outDir, "report.md")}`);
  if (!results.every((result) => result.ok) || serverErrors > 0) exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  stopServer();
}
process.exit(exitCode);
