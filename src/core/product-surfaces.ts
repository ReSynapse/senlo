/**
 * Product surfaces the apps may show. senlo serves one owner, ReSynapse (ADR 0254), so
 * the public site, account self-service and extra workspaces are hidden too. The friends
 * beta hid paid and third-party connection features (ADR 0164), the suite apps that open
 * gradually (Drive, AI chat) and workspace invitations; set an entry to `true` to show
 * it again. This only controls presentation: server routes keep their own
 * configuration, membership and permission checks.
 */
export const BETA_SURFACES = {
  /** `/app/billing`, plan cards and upgrade actions. */
  billing: false,
  /** Domains → "Find a new domain" search and checkout. Bringing a domain stays. */
  domainPurchase: false,
  /** Notion setup, Tasks, Notion task actions and task suggestions. */
  notion: false,
  /** "Use single sign-on instead" on sign-in. */
  singleSignOn: false,
  /** `/app/chat` and "Ask about this"; the server also needs a model (ADR 0182). */
  aiChat: false,
  /** `/app/drive`, "Save to Drive" on mail files and "Attach from Drive" in compose. */
  drive: false,
  /** Team → invite form, `/accept-invitation/<id>`, signup from an invitation link and the
   * native invitation entry. Members, roles and pending invitations stay listed. */
  invitations: false,
  /** Team → People (addresses on a workspace's domain, ADR 0190), `/accept-address/<id>`
   * and signup from an address invitation. Part of the paid plan; not shown yet. */
  people: false,
  /** The landing page, Pricing, Terms, Privacy and Acceptable use, their prerendered
   * HTML and sitemap. Without it "/" opens the app (ADR 0254). */
  publicSite: false,
  /** Account security → "Download your data" and "Delete account", web and native. */
  accountSelfService: false,
  /** Offering another organization: the empty-account link and the native Workspaces list.
   * `/app/new-organization` stays reachable by address for workspace isolation checks. */
  workspaces: false,
} as const satisfies Record<string, boolean>;

export type Surface = keyof typeof BETA_SURFACES;
export type Surfaces = Readonly<Record<Surface, boolean>>;

/** The beta selection, or every surface for local previews of hidden features. */
export function productSurfaces(revealHidden = false): Surfaces {
  if (!revealHidden) return BETA_SURFACES;
  return Object.fromEntries(Object.keys(BETA_SURFACES).map((key) => [key, true])) as Record<
    Surface,
    boolean
  >;
}

/** App routes owned by a surface. A hidden route falls through to Not found. */
const ROUTE_SURFACES: Record<string, (surfaces: Surfaces) => boolean> = {
  "/app/billing": (s) => s.billing,
  "/app/notion": (s) => s.notion,
  "/app/tasks": (s) => s.notion,
  "/app/integrations": (s) => s.notion,
  "/app/chat": (s) => s.aiChat,
  "/app/drive": (s) => s.drive,
  // Team only lists members and their roles; it opens with invitations or addresses for people.
  "/app/team": (s) => s.invitations || s.people,
  "/accept-invitation/:id": (s) => s.invitations,
  "/accept-address/:id": (s) => s.people,
  "/pricing": (s) => s.publicSite,
  "/terms": (s) => s.publicSite,
  "/privacy": (s) => s.publicSite,
  "/acceptable-use": (s) => s.publicSite,
};

export function routeVisible(path: string, surfaces: Surfaces): boolean {
  return ROUTE_SURFACES[path]?.(surfaces) ?? true;
}
