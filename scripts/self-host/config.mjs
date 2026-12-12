import { z } from "zod";

// Validate before generating any files, and again before a hosted operation.
// A private installation has one origin, one mail domain and no legacy redirects.
export function checkInstallation(product, { beforeProvision = false } = {}) {
  const settings = product.environments.production;
  const domain = product.mailDomain;
  if (product.selfHost !== true)
    throw new Error("Run npm run source:pack and use the fresh self-hosting copy.");
  if (!/^[a-z][a-z0-9-]{0,28}[a-z0-9]$/.test(product.name))
    throw new Error("Choose a 2–30 character lowercase resource name starting with a letter.");
  if (
    !z.hostname().safeParse(domain).success ||
    !domain.includes(".") ||
    /\.(test|invalid|localhost|example)$/.test(domain)
  )
    throw new Error("Enter your mail domain without a scheme or path.");
  if (
    !z.email().safeParse(product.workspaceOwnerEmail).success ||
    !product.workspaceOwnerEmail.endsWith("@" + domain)
  )
    throw new Error("The owner needs a working address on the mail domain.");
  if (!z.email().safeParse(settings.email.from).success || settings.email.provider !== "cloudflare")
    throw new Error("Enter a verified Cloudflare sender address.");
  const host = settings.url?.slice(8);
  if (
    !settings.url?.startsWith("https://") ||
    !z.hostname().safeParse(host).success ||
    !host.endsWith("." + domain)
  )
    throw new Error("Use an HTTPS origin on a subdomain of the mail domain, without a path.");
  if (!/^[a-f0-9]{32}$/.test(settings.domainServices.accountId))
    throw new Error("Enter the Cloudflare account ID.");
  if (
    !beforeProvision &&
    (!z.uuid().safeParse(settings.d1DatabaseId).success ||
      settings.d1DatabaseId === product.environments.development.d1DatabaseId)
  )
    throw new Error("Enter the UUID of your own production D1 database.");
  if (
    !/^[a-zA-Z0-9_-]{10,64}$/.test(settings.auth.turnstile.siteKey) ||
    /^[123]x0+[A-F]{2}$/.test(settings.auth.turnstile.siteKey)
  )
    throw new Error("Enter a real Turnstile site key for this hostname.");
  if (settings.aiGateway && !/^[a-z0-9-]{1,64}$/.test(settings.aiGateway))
    throw new Error("Choose a valid AI Gateway name or leave it empty.");
  if (
    settings.auth.publicSignupEnabled !== false ||
    settings.auth.publicMailDomain ||
    settings.auth.passkeyRpId ||
    settings.redirectHosts.length ||
    settings.domainServices.purchaseEnabled ||
    settings.legal.effectiveDate ||
    !settings.mailObjectEncryption
  )
    throw new Error("Use the private, single-domain configuration in product.example.json.");
}
