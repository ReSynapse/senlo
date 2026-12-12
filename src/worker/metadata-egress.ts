import { DurableObject } from "cloudflare:workers";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { HTTPException } from "hono/http-exception";

const idleMs = 5 * 60 * 1000;
const readinessMs = 30_000;

/** Bound native setup and health cleanup, even when a platform promise stalls. */
async function withinReadinessDeadline(
  work: (signal: AbortSignal, deadline: number) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const deadline = Date.now() + readinessMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Metadata container readiness expired."));
    }, readinessMs);
  });
  try {
    await Promise.race([work(controller.signal, deadline), expired]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function assertSingleton(ctx: DurableObjectState): void {
  const namespace = ctx.exports.MetadataEgress;
  if (!namespace || !ctx.id.equals(namespace.idFromName("metadata"))) {
    throw new HTTPException(503, { message: "Metadata transport is unavailable." });
  }
}

/** Private namespace; only its fixed metadata ID may allocate one lite container. */
export class MetadataEgress extends DurableObject<AppBindings> {
  private readiness: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: AppBindings) {
    assertLiveService(env);
    assertSingleton(ctx);
    super(ctx, env);
    if (ctx.container?.running) {
      void ctx
        .blockConcurrencyWhile(() =>
          withinReadinessDeadline(async (signal) => {
            assertLiveService(env);
            assertSingleton(ctx);
            signal.throwIfAborted();
            await ctx.container?.setInactivityTimeout(idleMs);
            signal.throwIfAborted();
          }),
        )
        .catch(() => {
          // The platform handles constructor failure; observe its rejected promise.
        });
    }
  }

  private async startAndCheck(): Promise<void> {
    return withinReadinessDeadline(async (signal, deadline) => {
      assertLiveService(this.env);
      assertSingleton(this.ctx);
      const container = this.ctx.container;
      if (!container) throw new Error("Metadata container is unavailable.");
      if (!container.running) {
        const image = container.images.base;
        if (!image) throw new Error("Metadata image is unavailable.");
        container.start({
          image,
          instance: "lite",
          enableInternet: true,
          env: { CIMD_LOCAL_FIXTURE: this.env.APP_ENV === "development" ? "true" : "false" },
        });
      }
      signal.throwIfAborted();
      await container.setInactivityTimeout(idleMs);
      signal.throwIfAborted();
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        assertLiveService(this.env);
        assertSingleton(this.ctx);
        try {
          const health = await container
            .getTcpPort(8080)
            .fetch("http://metadata.internal/healthz", {
              signal: AbortSignal.any([
                signal,
                AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))),
              ]),
              redirect: "manual",
            });
          signal.throwIfAborted();
          await health.body?.cancel();
          signal.throwIfAborted();
          if (health.status === 200) return;
        } catch {
          // Only the fixed GET health check is retried; the metadata POST is never replayed.
        }
        signal.throwIfAborted();
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      throw new Error("Metadata container readiness expired.");
    });
  }

  private ensureReady(): Promise<void> {
    if (this.readiness) return this.readiness;
    const current = this.startAndCheck();
    this.readiness = current;
    const clear = () => {
      if (this.readiness === current) this.readiness = null;
    };
    void current.then(clear, clear);
    return current;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      assertLiveService(this.env);
      assertSingleton(this.ctx);
      request.signal.throwIfAborted();
      if (request.method !== "POST" || new URL(request.url).pathname !== "/resource") {
        return new Response(null, { status: 404 });
      }
      await this.ensureReady();
      assertLiveService(this.env);
      assertSingleton(this.ctx);
      request.signal.throwIfAborted();
      const container = this.ctx.container;
      if (!container?.running) throw new Error("Metadata container stopped.");
      return await container.getTcpPort(8080).fetch(request);
    } catch (error) {
      if (error instanceof HTTPException) return error.getResponse();
      return new Response("Metadata transport is unavailable.", { status: 503 });
    }
  }
}
