import { signal } from "@preact/signals";

// Presentation only: how the rail looks on this device. Shared by the mailbox
// and the other workspace pages so collapsing or folding sticks across them.
const KEY = "senlo:sidebar:v1";

export type SidebarSection = "categories" | "apps";

interface Stored {
  collapsed?: boolean;
  folded?: SidebarSection[];
}

function read(): Stored {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) || "{}");
    return value && typeof value === "object" ? (value as Stored) : {};
  } catch {
    return {};
  }
}

const stored = read();
export const sidebarCollapsed = signal(stored.collapsed === true);
export const foldedSections = signal<ReadonlySet<SidebarSection>>(
  new Set(Array.isArray(stored.folded) ? stored.folded : []),
);

function save() {
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({ collapsed: sidebarCollapsed.peek(), folded: [...foldedSections.peek()] }),
    );
  } catch {
    // Without storage the choice lasts until reload.
  }
}

export function toggleSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.peek();
  save();
}

export function toggleSection(section: SidebarSection) {
  const next = new Set(foldedSections.peek());
  if (!next.delete(section)) next.add(section);
  foldedSections.value = next;
  save();
}
