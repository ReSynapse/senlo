import type { Signal } from "@preact/signals";

export function CodeField({ value, disabled }: { value: Signal<string>; disabled?: boolean }) {
  return (
    <label class="flex flex-col gap-1.5 text-sm font-medium">
      Authenticator code
      <input
        class="w-full rounded-control border border-line bg-surface px-3 py-2 text-base text-ink"
        value={value}
        onInput={(event) =>
          (value.value = event.currentTarget.value.replace(/\D/g, "").slice(0, 6))
        }
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        disabled={disabled}
      />
    </label>
  );
}
