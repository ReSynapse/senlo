import type { Signal } from "@preact/signals";
import type { TargetedEvent } from "preact";
import { useId } from "preact/hooks";

interface SelectFieldProps<T extends string> {
  label: string;
  value: Signal<T>;
  options: readonly { value: T; label: string }[];
  disabled?: boolean;
}

export function SelectField<T extends string>({
  label,
  value,
  options,
  disabled,
}: SelectFieldProps<T>) {
  const id = useId();
  const onChange = (event: TargetedEvent<HTMLSelectElement>) => {
    value.value = event.currentTarget.value as T;
  };
  return (
    <div class="flex flex-col gap-1.5">
      <label for={id} class="text-sm font-medium">
        {label}
      </label>
      <select id={id} value={value} onChange={onChange} disabled={disabled} class="field-select">
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
