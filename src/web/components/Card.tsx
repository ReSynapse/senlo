import type { ComponentChildren } from "preact";

export function Card({ children }: { children: ComponentChildren }) {
  return <div class="rounded-card border border-line bg-surface p-6">{children}</div>;
}
