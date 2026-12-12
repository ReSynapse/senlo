import type { AppBindings } from "./env.ts";

/** How long an agent download link works after `read_email_file` issues it (ADR 0261). */
export const AGENT_FILE_LINK_TTL_MS = 5 * 60_000;

/** Who issued the link and which file it names. Every field is rechecked on download. */
export interface AgentFileLink {
  userId: string;
  sessionId: string;
  grantId: string;
  organizationId: string;
  mailId: string;
  attachmentId: string;
  expiresAt: number;
}

const encoder = new TextEncoder();
const TOKEN = /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;

function base64url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function fromBase64url(value: string) {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function linkKey(env: Pick<AppBindings, "BETTER_AUTH_SECRET">) {
  if ((env.BETTER_AUTH_SECRET ?? "").length < 32) return null;
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.BETTER_AUTH_SECRET),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: encoder.encode("senlo:agent-file-link:v1"),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** A path that downloads one attachment for a few minutes without a browser session.
 * Holding it proves only that `read_email_file` ran; the download route rechecks the
 * session, consent, membership and ownership before it reads any bytes. */
export async function agentFileLinkPath(
  env: Pick<AppBindings, "BETTER_AUTH_SECRET">,
  link: Omit<AgentFileLink, "expiresAt">,
  now = Date.now(),
) {
  const key = await linkKey(env);
  if (!key) return null;
  const claims: AgentFileLink = { ...link, expiresAt: now + AGENT_FILE_LINK_TTL_MS };
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return {
    // In the query string, which Cloudflare's logs and the app's redaction drop.
    path: `/api/agent-files?link=${payload}.${base64url(new Uint8Array(signature))}`,
    expiresAt: new Date(claims.expiresAt),
  };
}

/** The link's claims when this installation signed it and it has not expired; else null. */
export async function readAgentFileLink(
  env: Pick<AppBindings, "BETTER_AUTH_SECRET">,
  token: string,
  now = Date.now(),
): Promise<AgentFileLink | null> {
  const match = TOKEN.exec(token);
  const key = match && (await linkKey(env));
  if (!match || !key) return null;
  try {
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        key,
        fromBase64url(match[2]!),
        encoder.encode(match[1]!),
      ))
    )
      return null;
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(match[1]!))) as AgentFileLink;
    const fields = [
      claims.userId,
      claims.sessionId,
      claims.grantId,
      claims.organizationId,
      claims.mailId,
      claims.attachmentId,
    ];
    if (fields.some((field) => typeof field !== "string" || !field)) return null;
    if (typeof claims.expiresAt !== "number" || claims.expiresAt <= now) return null;
    return claims;
  } catch {
    return null;
  }
}
