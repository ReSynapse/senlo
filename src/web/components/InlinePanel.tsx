import type { ComponentChildren } from "preact";
import { X } from "lucide-preact";

export function InlinePanel({
  title,
  close,
  className = "",
  children,
}: {
  title: string;
  close: () => void;
  className?: string;
  children: ComponentChildren;
}) {
  return (
    <section class={`inline-panel ${className}`} role="region" aria-label={title}>
      <header class="dialog-header">
        <h2>{title}</h2>
        <button type="button" class="icon-button" aria-label="Close editor" onClick={close}>
          <X size={19} />
        </button>
      </header>
      {children}
    </section>
  );
}
