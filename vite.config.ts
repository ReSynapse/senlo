import { cloudflare } from "@cloudflare/vite-plugin";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import product from "./product.json" with { type: "json" };
import { factoryPreview, PREVIEW_DIRECTORY } from "./scripts/preview-config.mjs";
import { prerenderPages } from "./scripts/prerender-pages.ts";

// Exposed to the web app as import.meta.env.VITE_PRODUCT_NAME and to
// index.html as %VITE_PRODUCT_NAME%. Only the display name is shipped, not
// the rest of product.json.
process.env.VITE_PRODUCT_NAME = product.displayName;
// The native app's URL scheme: the reset page hands a token only to its exact
// `<scheme>://reset-password` screen, the one the Worker emails (auth-links.ts).
process.env.VITE_MOBILE_APP_SCHEME = product.mobile.scheme;

// Operator identity quoted on /terms, /privacy and /acceptable-use, from
// product.json `environments.<mode>.legal` (display-only; ADR 0143). The Vite
// mode matches the cf environment (`cf deploy --mode staging`); an unknown mode
// or an empty value renders the pages without an operator name or contact.
function exposeLegalIdentity(mode: string) {
  const environments: Record<
    string,
    {
      legal?: {
        operator?: string;
        contactEmail?: string;
        effectiveDate?: string;
      };
    }
  > = product.environments;
  const legal = environments[mode]?.legal ?? {};
  process.env.VITE_LEGAL_OPERATOR = legal.operator ?? "";
  process.env.VITE_LEGAL_CONTACT_EMAIL = legal.contactEmail ?? "";
  process.env.VITE_LEGAL_EFFECTIVE_DATE = legal.effectiveDate ?? "";
}

// Canonical origin for prerendered pages, robots.txt and sitemap.xml, from
// product.json `environments.<mode>.url`; empty in development.
function siteUrl(mode: string): string {
  const environments: Record<string, { url?: string }> = product.environments;
  return (environments[mode]?.url ?? "").replace(/\/$/, "");
}

// Worker dependencies, optimized up front. Discovering one mid-request makes
// Vite re-optimize and reload, and the Workers runner crashes on the stale
// file ("does not exist ... in the optimize deps directory"). Add new
// server-side packages here.
const WORKER_DEPS = [
  "@better-auth/utils/otp",
  "better-auth/crypto",
  "better-auth/cookies",
  "@noble/hashes/sha2.js",
  "@better-auth/sso",
  "@better-auth/mcp",
  "@better-auth/cimd",
  "@cloudflare/containers",
  "better-auth/plugins/jwt",
  "better-auth/oauth2",
  "@modelcontextprotocol/server",
  "postal-mime",
  "htmlparser2",
  "entities",
  "hono",
  "hono/body-limit",
  "hono/http-exception",
  "drizzle-orm",
  "drizzle-orm/d1",
  "drizzle-orm/sqlite-core",
  "better-auth/minimal",
  "better-auth/api",
  "better-auth/adapters/drizzle",
  "better-auth/plugins/organization",
  "@better-auth/expo",
  "@polar-sh/sdk/2026-10",
  "@polar-sh/sdk/2026-10/services/checkouts",
  "@polar-sh/sdk/2026-10/services/customer_sessions",
  "@polar-sh/sdk/2026-10/services/customers",
  "zod",
];

// Web app dependencies, optimized up front for the same reason. Pages load
// lazily (src/web/app.tsx), and Vite reuses a cached optimization while the
// lockfile and this config are unchanged, so a package a page imports that the
// cache lacks (the editor's prosemirror-*) is found mid-load: Vite
// re-optimizes and requests already in flight fail with "504 Outdated Optimize
// Dep". test/config/vite-optimize-deps.test.ts keeps this list in step with
// the packages src/web/main.tsx reaches; add new client packages here.
const CLIENT_DEPS = [
  "@better-auth/sso/client",
  "@js-temporal/polyfill",
  "@noble/hashes/sha2.js",
  "@preact/signals",
  "@preact/signals-core",
  "@preact/signals/utils",
  "@tanstack/query-core",
  "better-auth/client",
  "better-auth/client/plugins",
  "hoofd/preact",
  "html-to-text",
  "lucide-preact",
  "postal-mime",
  "preact",
  "preact-iso",
  "preact/hooks",
  "prosemirror-commands",
  "prosemirror-history",
  "prosemirror-inputrules",
  "prosemirror-keymap",
  "prosemirror-model",
  "prosemirror-schema-list",
  "prosemirror-state",
  "prosemirror-view",
  "qrcode-generator",
  "zod",
];

// Pages load lazily (src/web/app.tsx) and the Temporal polyfill only where
// Temporal is missing. Without a group, Rolldown places its shared runtime
// helpers beside the polyfill, and every page then preloads ~160 KB.
const CLIENT_CHUNKS = [{ name: "temporal", test: /node_modules[\\/](@js-temporal|jsbi)[\\/]/ }];

// Browsers with native Temporal skip the polyfill: client imports of it resolve
// to src/web/lib/temporal.ts, which loads it only where Temporal is missing.
// The shim's own import still reaches the real package.
const TEMPORAL_SHIM = fileURLToPath(new URL("./src/web/lib/temporal.ts", import.meta.url));
function nativeTemporal(): Plugin {
  return {
    name: "senlo:native-temporal",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "client",
    resolveId(source, importer) {
      if (source === "@js-temporal/polyfill" && importer?.split("?")[0] !== TEMPORAL_SHIM)
        return TEMPORAL_SHIM;
    },
  };
}

// zod re-exports every locale as `z.locales`; the Worker build keeps the whole
// namespace (~230 KB unminified). Nothing selects another locale, so only the
// English one, which zod installs by default, is bundled. Messages are unchanged.
const ZOD_LOCALES = "\0senlo:zod-locales";
function englishZodLocale(): Plugin {
  let english: string | undefined;
  return {
    name: "senlo:zod-english-locale",
    enforce: "pre",
    async resolveId(source, importer) {
      if (source !== "../locales/index.js" || !/[\\/]zod[\\/]v4[\\/]/.test(importer ?? "")) return;
      english ??= (await this.resolve("../locales/en.js", importer))?.id;
      return english ? ZOD_LOCALES : undefined;
    },
    load(id) {
      if (id === ZOD_LOCALES) return `export { default as en } from ${JSON.stringify(english)};`;
    },
  };
}

export default defineConfig(({ mode }) => {
  const preview = factoryPreview(mode);
  exposeLegalIdentity(mode);
  // Expose the owner form only in the distribution and the local preview.
  // The Worker alone decides which addresses may register.
  process.env.VITE_OWNER_SETUP = preview || Reflect.get(product, "selfHost") === true ? "1" : "";
  const site = siteUrl(mode);
  process.env.VITE_SITE_URL = site;
  // Local previews of surfaces hidden for the beta (ADR 0164). The web app also
  // requires a development server, so a build never reveals them.
  process.env.VITE_REVEAL_HIDDEN_SURFACES =
    mode === "development" && process.env.SENLO_REVEAL_HIDDEN_SURFACES === "1" ? "1" : "";
  return {
    ...(preview ? { envDir: PREVIEW_DIRECTORY } : {}),
    plugins: [
      nativeTemporal(),
      englishZodLocale(),
      preact(),
      prerenderPages({ site, mode }),
      tailwindcss(),
      cloudflare({
        ...(preview ? { remoteBindings: false } : {}),
        persistState: {
          path: process.env.SENLO_LOCAL_STATE_DIR ?? ".cloudflare/state",
        },
      }),
    ],
    environments: {
      ssr: { optimizeDeps: { include: WORKER_DEPS } },
      client: {
        optimizeDeps: { include: CLIENT_DEPS },
        build: {
          sourcemap: Boolean(process.env.SENLO_SOURCEMAP),
          rolldownOptions: { output: { codeSplitting: { groups: CLIENT_CHUNKS } } },
        },
      },
    },
    server: {
      fs: {
        deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.self-host/**", "**/.dev.vars*"],
      },
      ...(preview ? { host: "127.0.0.1" } : {}),
      port: Number(process.env.PORT ?? 5173),
      strictPort: true,
      warmup: { clientFiles: ["./src/web/main.tsx"] },
    },
  };
});
