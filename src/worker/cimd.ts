import { createCimdClientDiscovery } from "@better-auth/cimd";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";

export type MetadataTransport = Parameters<
  typeof createCimdClientDiscovery
>[0]["fetchClientMetadataResource"];
const permittedHeaders = new Set(["accept", "if-none-match", "if-modified-since"]);

/** No account cookies, bearer credentials or arbitrary client headers cross this port. */
export function metadataTransport(env: AppBindings): MetadataTransport {
  assertLiveService(env);
  return async (input, init) => {
    assertLiveService(env);
    // Workers supports follow/manual, while the provider requests "error".
    // The private transport never follows; the provider rejects returned 3xx.
    const request = new Request(input, { ...init, redirect: "manual" });
    request.signal.throwIfAborted();
    if (!["GET", "HEAD"].includes(request.method)) throw new Error("Unsupported metadata method.");
    const headers: [string, string][] = [];
    for (const [name, value] of request.headers) {
      if (!permittedHeaders.has(name)) throw new Error("Unsupported metadata header.");
      headers.push([name, value]);
    }
    if (!env.CIMD_EGRESS) throw new Error("Metadata transport is not configured.");
    return env.CIMD_EGRESS.getByName("metadata").fetch(
      new Request("http://metadata.internal/resource", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: request.url, method: request.method, headers }),
        signal: request.signal,
        redirect: "manual",
      }),
    );
  };
}

export function metadataDiscovery(transport: MetadataTransport) {
  return createCimdClientDiscovery({
    fetchClientMetadataResource: transport,
    metadataProfile: "mcp-2026-07-28",
    maxCacheEntries: 256,
    metadataRevalidationInterval: "10m",
  });
}
