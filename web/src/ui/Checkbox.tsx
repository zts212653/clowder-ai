import { useEffect, useRef, type ReactNode } from "react";
import "./Checkbox.css";

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Tri-state indeterminate dash (sets native input.indeterminate). */
  indeterminate?: boolean;
  disabled?: boolean;
  /** Control size: "md" (16px, default) or "sm" (14px for pills/compact bars). */
  size?: "md" | "sm";
  /** Accent semantics: "default" (brand solid) or "danger" (destructive acknowledgement). */
  tone?: "default" | "danger";
  /** Align box with the first line when label wraps across multiple lines. */
  align?: "center" | "top";
  /** Optional inline label; omit to render a bare control inside an outer <label> or header. */
  children?: ReactNode;
  ariaLabel?: string;
  title?: string;
  id?: string;
  name?: string;
  className?: string;
}

export function Checkbox({
  checked,
  onChange,
  indeterminate = false,
  disabled = false,
  size = "md",
  tone = "default",
  align = "center",
  children,
  ariaLabel,
  title,
  id,
  name,
  className,
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const modifiers = [
    size === "sm" ? "is-sm" : "",
    tone === "danger" ? "is-danger" : "",
    align === "top" ? "is-top" : "",
    disabled ? "is-disabled" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const control = (
    <span
      className={
        children === undefined
          ? ["cb-ctrl", modifiers, className ?? ""].filter(Boolean).join(" ")
          : "cb-ctrl"
      }
      title={children === undefined ? title : undefined}
    >
      <input
        ref={inputRef}
        id={id}
        name={name}
        type="checkbox"
        className="cb-input"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="cb-box" aria-hidden="true">
        <svg className="cb-glyph" viewBox="0 0 14 14">
          <path className="cb-check-path" d="M2.6 7.3 5.5 10.2 11.4 4.1" />
          <path className="cb-dash-path" d="M3.2 7h7.6" />
        </svg>
      </span>
    </span>
  );

  if (children === undefined) {
    return control;
  }

  const rootClass = ["cb", modifiers, className ?? ""].filter(Boolean).join(" ");

  return (
    <label className={rootClass} title={title}>
      {control}
      <span className="cb-label">{children}</span>
    </label>
  );
}
