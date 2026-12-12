// Build time only: scripts/prerender-pages.ts bundles this module for Node and
// calls `prerender` once per public page. See docs/frontend.md#prerendering.
import { HoofdProvider, createDispatcher } from "hoofd/preact";
import { locationStub, default as renderToString } from "preact-iso/prerender";
import { App } from "./app.tsx";
import { SITE_URL } from "./lib/head.ts";
import { PUBLIC_PAGES } from "./public-pages.ts";
import { createServices } from "./services.ts";

interface HeadElement {
  type: string;
  props: Record<string, string>;
  children?: string;
}

const PRODUCT = import.meta.env.VITE_PRODUCT_NAME;

export async function prerender(path: string) {
  if (!PUBLIC_PAGES.some((page) => page.path === path))
    throw new Error(`${path} is not a public page; only PUBLIC_PAGES are prerendered.`);
  locationStub(path);
  const head = createDispatcher();
  // A signed-out visitor: the session stays "unknown" until the browser asks.
  const services = createServices(SITE_URL || "http://localhost");
  const { html } = await renderToString(
    <HoofdProvider value={head}>
      <App services={services} />
    </HoofdProvider>,
  );
  const { title, metas, links } = head.toStatic();
  const elements: HeadElement[] = [
    ...metas.map((props) => ({ type: "meta", props: decoded(props) })),
    ...links.map((props) => ({ type: "link", props: decoded(props) })),
  ];
  if (path === "/" && SITE_URL) elements.push(jsonLd(landingData()));
  return { html, title, head: elements };
}

// Hoofd escapes meta content; the page writer escapes every attribute itself.
function decoded(props: Record<string, unknown>): Record<string, string> {
  const entities: Record<string, string> = {
    "&quot;": '"',
    "&#x27;": "'",
    "&lt;": "<",
    "&gt;": ">",
    "&amp;": "&",
  };
  return Object.fromEntries(
    Object.entries(props)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([key, value]) => [
        key,
        value.replace(/&(?:quot|#x27|lt|gt|amp);/g, (entity) => entities[entity]!),
      ]),
  );
}

function jsonLd(data: unknown): HeadElement {
  return {
    type: "script",
    props: { type: "application/ld+json" },
    // A data block, not script, so the CSP does not apply; "<" is escaped so it cannot close the tag.
    children: JSON.stringify(data).replace(/</g, "\\u003c"),
  };
}

function landingData() {
  const description = PUBLIC_PAGES[0].description;
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        name: PRODUCT,
        url: `${SITE_URL}/`,
        description,
      },
      {
        "@type": "SoftwareApplication",
        name: PRODUCT,
        url: `${SITE_URL}/`,
        description,
        applicationCategory: "BusinessApplication",
        operatingSystem: "Web",
        image: `${SITE_URL}/icon-512.png`,
        offers: { "@type": "Offer", price: "0", priceCurrency: "EUR" },
      },
    ],
  };
}
