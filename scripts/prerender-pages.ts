// Writes the public pages (src/web/public-pages.ts) to static HTML during the
// client build. See docs/frontend.md#prerendering.
//
// The pages render in a separate server build of src/web/prerender.tsx rather
// than through @preact/preset-vite's `prerender` option: that option adds a
// second client entry, and Rolldown then splits the app's start-up code into
// many shared chunks. Here the browser bundle is unchanged.
import preact from "@preact/preset-vite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "vite";
import { BETA_SURFACES } from "../src/core/product-surfaces.ts";
import { PUBLIC_PAGES, type PublicPage } from "../src/web/public-pages.ts";

/** A single-owner build has no public site: no pages, no sitemap (ADR 0254). */
const PAGES: readonly PublicPage[] = BETA_SURFACES.publicSite ? PUBLIC_PAGES : [];

interface HeadElement {
  type: string;
  props: Record<string, string>;
  children?: string;
}
export interface PrerenderedPage {
  html: string;
  title: string;
  head: HeadElement[];
}

/**
 * index.html stays the empty app shell, marked noindex, that the asset server
 * returns for every path without a file (all of /app). "/" becomes landing.html,
 * which the Worker serves for "/"; the other pages become `<path>.html`, which
 * the asset server serves at `/<path>` without a trailing-slash redirect.
 */
export function prerenderPages({ site, mode }: { site: string; mode: string }): Plugin {
  let root = "";
  return {
    name: "senlo:prerender-pages",
    apply: "build",
    enforce: "post",
    applyToEnvironment: (environment) => environment.name === "client",
    configResolved(config) {
      root = config.root;
    },
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset") this.error("index.html is missing from the client build");
        const template = String(index.source);
        const renderer = PAGES.length ? await loadRenderer(root, mode) : null;
        try {
          for (const { path } of PAGES) {
            if (!renderer) break;
            const page = await renderer.prerender(path);
            this.emitFile({
              type: "asset",
              fileName: path === "/" ? "landing.html" : `${path.slice(1)}.html`,
              source: document(template, page),
            });
          }
        } finally {
          await renderer?.dispose();
        }
        index.source = template.replace(
          "</head>",
          '  <meta name="robots" content="noindex" />\n  </head>',
        );
        this.emitFile({ type: "asset", fileName: "robots.txt", source: robots(site) });
        if (site && PAGES.length)
          this.emitFile({ type: "asset", fileName: "sitemap.xml", source: sitemap(site) });
      },
    },
  };
}

async function loadRenderer(root: string, mode: string) {
  // Inside node_modules so the bundle's bare imports resolve to the project's packages.
  const outDir = await mkdtemp(join(root, "node_modules", ".senlo-prerender-"));
  const dispose = () => rm(outDir, { recursive: true, force: true });
  try {
    await build({
      configFile: false,
      root,
      mode,
      logLevel: "warn",
      plugins: [preact()],
      build: {
        ssr: "src/web/prerender.tsx",
        outDir,
        emptyOutDir: false,
        rolldownOptions: { output: { entryFileNames: "prerender.mjs" } },
      },
    });
    const module = (await import(pathToFileURL(join(outDir, "prerender.mjs")).href)) as {
      prerender(path: string): Promise<PrerenderedPage>;
    };
    // Lazy routes load their chunks from outDir while rendering, so it stays until dispose.
    return { prerender: module.prerender, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

const escapeText = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (value: string) => escapeText(value).replace(/"/g, "&quot;");

function element({ type, props, children }: HeadElement): string {
  const attributes = Object.entries(props)
    .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
    .join("");
  return type === "meta" || type === "link"
    ? `<${type}${attributes} />`
    : `<${type}${attributes}>${children ?? ""}</${type}>`;
}

function document(template: string, page: PrerenderedPage): string {
  const replaced = template
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeText(page.title)}</title>`)
    .replace("</head>", `${page.head.map((tag) => `  ${element(tag)}\n`).join("")}  </head>`)
    .replace('<div id="app"></div>', `<div id="app">${page.html}</div>`);
  if (!replaced.includes('type="isodata"')) throw new Error("index.html has no empty #app root");
  return replaced;
}

// "/app$" and "/app/" rather than "/app", which would also match /apple-touch-icon.png.
function robots(site: string): string {
  if (!PAGES.length) return "User-agent: *\nDisallow: /\n";
  const lines = ["User-agent: *", "Disallow: /app$", "Disallow: /app/", "Disallow: /api/"];
  if (site) lines.push("", `Sitemap: ${site}/sitemap.xml`);
  return lines.join("\n") + "\n";
}

function sitemap(site: string): string {
  const urls = PAGES.map(({ path }) => `  <url><loc>${site}${path}</loc></url>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n");
}
