/**
 * Categories every new workspace starts with. The model reads each line as
 * `<name>: <description>` and scores them against each other, so two that both
 * fit one message split its score and neither reaches the bar. People and Work
 * are told apart by subject (personal or business), not by "a person wrote it"
 * (ADR 0222). This wording was measured on real mail: re-run that check before
 * changing it. Existing workspaces keep the descriptions stored with them.
 */
export const DEFAULT_CATEGORIES = [
  {
    name: "People",
    description:
      "Messages a person wrote to you about personal matters: friends, family and private life",
    color: "sage",
    view: "chat",
  },
  {
    name: "Work",
    description:
      "Messages a person wrote to you about business: clients, projects, suppliers, support cases, introductions and meeting invitations",
    color: "blue",
    view: "chat",
  },
  {
    name: "Updates",
    description: "Newsletters, product updates and automated notifications",
    color: "amber",
    view: "page",
  },
  {
    name: "Invoices",
    description: "Invoices, bills and payment requests addressed to this business",
    color: "rose",
    view: "page",
  },
] as const satisfies readonly {
  name: string;
  description: string;
  color: "sage" | "blue" | "amber" | "rose" | "violet";
  view: "chat" | "page";
}[];

/**
 * Categories senlo may suggest adding (ADR 0219). The model only picks a key
 * from this list; names and descriptions are ours, never model-written text.
 * A key is offered only while the workspace has no category with its name.
 */
export const CATEGORY_CATALOG = [
  {
    key: "newsletters",
    name: "Newsletters",
    description: "Newsletters, digests and articles you subscribed to.",
    color: "blue",
    view: "page",
  },
  {
    key: "receipts",
    name: "Receipts",
    description: "Order confirmations, receipts and payment confirmations for purchases.",
    color: "amber",
    view: "page",
  },
  {
    key: "shipping",
    name: "Shipping",
    description: "Delivery updates and tracking for parcels and orders.",
    color: "sage",
    view: "page",
  },
  {
    key: "travel",
    name: "Travel",
    description: "Flight, train, hotel and rental bookings, itineraries and check-in reminders.",
    color: "violet",
    view: "page",
  },
  {
    key: "security",
    name: "Security",
    description: "Sign-in alerts, verification codes and account security notices.",
    color: "rose",
    view: "page",
  },
  {
    key: "events",
    name: "Events",
    description: "Invitations, tickets and reminders for events, meetups and appointments.",
    color: "violet",
    view: "page",
  },
  {
    key: "social",
    name: "Social",
    description: "Notifications from social networks and community sites.",
    color: "blue",
    view: "page",
  },
  {
    key: "promotions",
    name: "Promotions",
    description: "Sales, offers, discounts and marketing from shops and brands.",
    color: "amber",
    view: "page",
  },
  {
    key: "banking",
    name: "Banking",
    description: "Statements and notices from banks, cards, investments and tax offices.",
    color: "sage",
    view: "page",
  },
  {
    key: "support",
    name: "Support",
    description: "Conversations with customer support and help desks.",
    color: "sage",
    view: "chat",
  },
  {
    key: "jobs",
    name: "Jobs",
    description: "Job applications, recruiters and interview scheduling.",
    color: "violet",
    view: "chat",
  },
] as const satisfies readonly {
  key: string;
  name: string;
  description: string;
  color: "sage" | "blue" | "amber" | "rose" | "violet";
  view: "chat" | "page";
}[];

export type CatalogCategory = (typeof CATEGORY_CATALOG)[number];
export type CatalogKey = CatalogCategory["key"];

export const CATALOG_KEYS = CATEGORY_CATALOG.map((entry) => entry.key) as [
  CatalogKey,
  ...CatalogKey[],
];

export function catalogEntry(key: string): CatalogCategory | undefined {
  return CATEGORY_CATALOG.find((entry) => entry.key === key);
}

/** Catalog entries the workspace has not added yet, matched by name. */
export function missingCatalog(existingNames: readonly string[]): CatalogCategory[] {
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  return CATEGORY_CATALOG.filter((entry) => !taken.has(entry.name.toLowerCase()));
}

/** A model pick applies at 65%; from 40% it is only offered as a suggestion. */
export const CATEGORY_APPLY_CONFIDENCE = 0.65;
export const CATEGORY_SUGGEST_CONFIDENCE = 0.4;
/** Uncategorised messages pointing at one catalog key before it is suggested. */
export const NEW_CATEGORY_MIN_MESSAGES = 2;
export const NEW_CATEGORY_WINDOW_DAYS = 30;
