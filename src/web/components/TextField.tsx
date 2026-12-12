import type { Signal } from "@preact/signals";
import type { TargetedEvent } from "preact";
import { useId } from "preact/hooks";

interface TextFieldProps {
  label: string;
  value: Signal<string>;
  error?: string;
  type?: "text" | "email" | "password";
  autoComplete?: string;
  multiline?: boolean;
  placeholder?: string;
  disabled?: boolean;
  /** Static text after the input, e.g. an address's `@domain`. */
  suffix?: string;
  /** Short guidance under the field. */
  help?: string;
  /** Keeps the label for assistive tech only, when a heading right above already names it. */
  labelHidden?: boolean;
}

export function TextField({
  label,
  value,
  error,
  type = "text",
  multiline,
  ...rest
}: TextFieldProps) {
  const id = useId();
  const onInput = (event: TargetedEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    value.value = event.currentTarget.value;
  };
  const described =
    [rest.suffix && `${id}-suffix`, rest.help && `${id}-help`, error && `${id}-error`]
      .filter(Boolean)
      .join(" ") || undefined;
  const shared = {
    id,
    name: id,
    value,
    onInput,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": described,
    placeholder: rest.placeholder,
    disabled: rest.disabled,
    class: rest.suffix
      ? "min-w-0 flex-1 bg-transparent px-3 py-2 text-sm text-ink placeholder:text-muted focus-visible:outline-none"
      : "w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted aria-invalid:border-danger",
  };
  const input = multiline ? (
    <textarea {...shared} rows={3} />
  ) : type === "email" ? (
    // Preact 11 types <input> as a union keyed on literal `type` values.
    <input {...shared} type="email" autoComplete={rest.autoComplete} />
  ) : type === "password" ? (
    <input {...shared} type="password" autoComplete={rest.autoComplete} />
  ) : (
    <input {...shared} type="text" autoComplete={rest.autoComplete} />
  );
  return (
    <div class="flex flex-col gap-1.5">
      <label for={id} class={rest.labelHidden ? "sr-only" : "text-sm font-medium"}>
        {label}
      </label>
      {rest.suffix ? (
        <div
          class={`flex items-center rounded-control border bg-surface focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${error ? "border-danger" : "border-line"}`}
        >
          {input}
          <span id={`${id}-suffix`} class="shrink-0 pr-3 text-sm text-muted">
            {rest.suffix}
          </span>
        </div>
      ) : (
        input
      )}
      {rest.help && (
        <p id={`${id}-help`} class="text-sm text-muted">
          {rest.help}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} class="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
