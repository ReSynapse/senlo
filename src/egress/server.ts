import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { validateClientIdUrl } from "@better-auth/cimd";
import { z } from "zod";

const forwardHeaders = new Set(["accept", "if-none-match", "if-modified-since"]);
const responseHeaders = new Set([
  "content-type",
  "cache-control",
  "etag",
  "last-modified",
  "expires",
  "date",
  "age",
  "vary",
  "location",
]);
const envelope = z
  .object({
    url: z.string().min(1).max(2048),
    method: z.enum(["GET", "HEAD"]),
    headers: z.array(z.tuple([z.string().max(64), z.string().max(2048)])).max(3),
  })
  .strict();
export const localCimdClient = "https://senlo-cimd-client.example.test/metadata.json";
export const localCimdCallback = "https://client.example.test/callback";
type Transport = typeof fetchClientMetadataResource;

/** Private container port only: the public Worker never routes arbitrary requests here. */
export function createMetadataServer(
  options: { transport?: Transport; localFixture?: boolean } = {},
) {
  let active = 0;
  const transport = options.transport ?? fetchClientMetadataResource;
  return createServer(
    { maxHeaderSize: 8192, requestTimeout: 6000, headersTimeout: 6000 },
    (request, response) => {
      void serve(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
    },
  );
  async function serve(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"status":"ok"}');
      return;
    }
    if (request.method !== "POST" || request.url !== "/resource") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (active >= 16) {
      response.writeHead(429);
      response.end();
      return;
    }
    active++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    controller.signal.addEventListener(
      "abort",
      () => {
        if (!request.complete) request.destroy();
      },
      { once: true },
    );
    response.once("close", () => controller.abort());
    let operation: Promise<Response> | null = null;
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 8192) throw new Error("Envelope too large.");
        chunks.push(Buffer.from(chunk));
      }
      const body = envelope.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (validateClientIdUrl(body.url) !== null) throw new Error("Invalid metadata URL.");
      const headers = new Headers();
      for (const [name, value] of body.headers) {
        if (!forwardHeaders.has(name.toLowerCase()) || headers.has(name))
          throw new Error("Unsupported metadata header.");
        headers.set(name, value);
      }
      if (controller.signal.aborted) throw new Error("Metadata request cancelled.");
      if (options.localFixture && body.url === localCimdClient) {
        const metadata = {
          client_id: localCimdClient,
          client_name: "Local CIMD journey assistant",
          redirect_uris: [localCimdCallback],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope:
            "openid profile offline_access profile:read mail:read mail:draft mail:manage categories:manage",
        };
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60",
        });
        response.end(body.method === "HEAD" ? undefined : JSON.stringify(metadata));
        return;
      }
      // Provider-owned Node transport resolves once, rejects every nonpublic answer,
      // pins the approved address, and preserves original Host/SNI/certificate checks.
      operation = Promise.resolve(
        transport(body.url, {
          method: body.method,
          headers,
          signal: controller.signal,
          redirect: "manual",
        }),
      );
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(new Error("Metadata deadline exceeded.")),
          { once: true },
        );
      });
      const upstream = await Promise.race([operation, aborted]);
      const forwarded: Record<string, string> = {};
      for (const [name, value] of upstream.headers)
        if (responseHeaders.has(name)) forwarded[name] = value;
      const content: Uint8Array[] = [];
      let total = 0;
      const reader = upstream.body?.getReader();
      try {
        if (reader && body.method !== "HEAD") {
          while (true) {
            const part = await Promise.race([reader.read(), aborted]);
            if (part.done) break;
            total += part.value.byteLength;
            if (total > 65536) throw new Error("Metadata resource too large.");
            content.push(part.value);
          }
        }
      } finally {
        await reader?.cancel().catch(() => {});
      }
      response.writeHead(upstream.status, forwarded);
      response.end(body.method === "HEAD" ? undefined : Buffer.concat(content));
    } catch {
      controller.abort();
      if (!response.headersSent) response.writeHead(503);
      response.end();
    } finally {
      clearTimeout(timeout);
      // A timed-out OS DNS lookup cannot be cancelled. Keep its slot occupied
      // until it settles instead of admitting unbounded abandoned lookups.
      if (operation)
        void operation.then(
          () => {
            active--;
          },
          () => {
            active--;
          },
        );
      else active--;
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createMetadataServer({ localFixture: process.env.CIMD_LOCAL_FIXTURE === "true" }).listen(
    8080,
    "0.0.0.0",
  );
}
