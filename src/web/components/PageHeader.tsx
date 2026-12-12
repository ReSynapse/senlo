import type { ComponentChildren } from "preact";

export function PageHeader(props: {
  title: string;
  description?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <header class="flex flex-wrap items-end justify-between gap-4">
      <div class="min-w-0">
        <h1 class="break-words text-2xl font-semibold tracking-tight">{props.title}</h1>
        {props.description && (
          <p class="mt-1.5 max-w-[60ch] break-words text-sm text-muted">{props.description}</p>
        )}
      </div>
      {props.actions}
    </header>
  );
}
