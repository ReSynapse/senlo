import type { ButtonHTMLAttributes, ComponentChildren } from "preact";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "destructive";

/** Classes of the one button family in style.css (DESIGN.md "Shape › Buttons"). */
export const BUTTON_CLASSES: Record<Variant, string> = {
  primary: "primary-button",
  secondary: "secondary-button",
  ghost: "quiet-button",
  /** Quiet red, for a row's Remove. */
  danger: "quiet-button danger-text",
  /** Solid red, for confirming something that cannot be undone. */
  destructive: "primary-button danger-button",
};

interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "class"> {
  variant?: Variant;
  /** Work this button started is running: it shows a spinner and cannot be pressed again. */
  busy?: boolean;
  children: ComponentChildren;
}

export function Button({ variant = "primary", busy, disabled, children, ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      class={BUTTON_CLASSES[variant]}
    >
      {children}
    </button>
  );
}
