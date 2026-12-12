// Generates the Web Push (VAPID) key pair for one environment (ADR 0223,
// docs/notifications.md#turning-it-on-for-a-hosted-environment).
//
//   node scripts/web-push-keys.mjs <private-key-file>
//
// Writes the private key to a new 0600 file and prints only the public key,
// which goes in product.json as `webPush.publicKey`. The private key becomes
// the WEB_PUSH_PRIVATE_KEY Worker secret; it never belongs in the repository.
import { webcrypto } from "node:crypto";
import { writeFileSync } from "node:fs";

const target = process.argv[2];
if (!target) {
  console.error("Usage: node scripts/web-push-keys.mjs <private-key-file>");
  process.exit(1);
}
const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
]);
const { d } = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
const publicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", pair.publicKey)).toString(
  "base64url",
);
// `wx` refuses to replace a key that subscriptions may already depend on.
writeFileSync(target, d, { mode: 0o600, flag: "wx" });
console.log(publicKey);
