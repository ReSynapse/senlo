/**
 * Public pages written to static HTML at build time (vite.config.ts) and listed
 * in sitemap.xml. Every other path, including all of /app, loads the unrendered
 * app shell, which tells crawlers not to index it (docs/frontend.md#prerendering).
 *
 * Plain data: vite.config.ts imports this file in Node.
 */
export interface PublicPage {
  path: string;
  /** Full document title; the landing page sets its own, the rest end in the product name. */
  title: string;
  description: string;
}

export const PUBLIC_PAGES = [
  {
    path: "/",
    title: "ReSynapse Mail · Mail that reads like a conversation",
    description:
      "Business mail, your calendar and an AI assistant in one calm place. The assistant drafts; only you press send. Free during the friends and family beta.",
  },
  {
    path: "/pricing",
    title: "Pricing · ReSynapse Mail",
    description:
      "ReSynapse Mail is free during the friends and family beta, with no card to add. Any paid plan will be announced before it starts.",
  },
  {
    path: "/terms",
    title: "Terms of Service · ReSynapse Mail",
    description:
      "The terms for using ReSynapse Mail: accounts, your content, acceptable use, the beta and how the service can change or end.",
  },
  {
    path: "/privacy",
    title: "Privacy Policy · ReSynapse Mail",
    description:
      "What ReSynapse Mail stores, why, how long it keeps it and your choices. No ads, no data sales, and your mail never trains AI models.",
  },
  {
    path: "/acceptable-use",
    title: "Acceptable Use Policy · ReSynapse Mail",
    description:
      "What you may not send or store with ReSynapse Mail, and how abuse reports are handled.",
  },
] as const satisfies readonly PublicPage[];

export type PublicPath = (typeof PUBLIC_PAGES)[number]["path"];

export function publicPage(path: PublicPath): PublicPage {
  return PUBLIC_PAGES.find((page) => page.path === path)!;
}
