import { useLink, useMeta, useTitle } from "hoofd/preact";
import { publicPage, type PublicPath } from "../public-pages.ts";

/** The deployed origin from product.json (`environments.<mode>.url`); empty in development. */
export const SITE_URL = (import.meta.env.VITE_SITE_URL ?? "").replace(/\/$/, "");
const PRODUCT = import.meta.env.VITE_PRODUCT_NAME;

/** The document title when no page sets its own, such as signed-in pages. */
export function useDefaultHead() {
  useTitle(PRODUCT);
}

/** A page outside the app names itself in the tab: "Sign in · ReSynapse Mail". */
export function usePageTitle(title: string) {
  useTitle(`${title} · ${PRODUCT}`);
}

/**
 * Title, description, canonical URL and share card for a prerendered public
 * page. Hoofd writes these into the static HTML at build time and keeps the
 * document head in step on client navigation.
 */
export function usePublicHead(path: PublicPath) {
  const page = publicPage(path);
  const url = SITE_URL ? SITE_URL + path : "";
  useTitle(page.title);
  useMeta({ name: "description", content: page.description });
  useMeta({ property: "og:type", content: "website" });
  useMeta({ property: "og:site_name", content: PRODUCT });
  useMeta({ property: "og:title", content: page.title });
  useMeta({ property: "og:description", content: page.description });
  useMeta({ name: "twitter:card", content: "summary_large_image" });
  if (url) {
    // Constant per page, so the hook order never changes between renders.
    useMeta({ property: "og:url", content: url });
    useMeta({ property: "og:image", content: `${SITE_URL}/og-image.png` });
    useMeta({ property: "og:image:width", content: "1200" });
    useMeta({ property: "og:image:height", content: "630" });
    useMeta({
      property: "og:image:alt",
      content: `${PRODUCT}: mail that reads like a conversation`,
    });
    useLink({ rel: "canonical", href: url });
  }
}
