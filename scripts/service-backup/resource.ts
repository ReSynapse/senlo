/** The supported offline operator enables --expose-gc with a bounded V8 heap.
 * Reclaim unreachable RPC/framing buffers at bounded operation boundaries.
 * Peak RSS is never reset; this is runtime behavior, not a measurement filter. */
import { setImmediate } from "node:timers/promises";

export async function releaseTransientMemory() {
  if (typeof globalThis.gc !== "function") return;
  globalThis.gc();
  // RPC proxy finalizers run after collection. Give them an event-loop turn,
  // then reclaim the buffers they released before accepting the next batch.
  await setImmediate();
  globalThis.gc();
}
