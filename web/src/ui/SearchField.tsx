import { useRef, type KeyboardEventHandler, type ReactNode, type Ref } from "react";
import { Search, X } from "lucide-react";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import { shouldClearSearchOnEscape } from "../lib/searchField";
import "./SearchField.css";

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  /**
   * Visual surface matched to host context:
   * - "card": quiet white floating card on canvas/toolbars (matches SelectField filter)
   * - "subtle": recessed neutral slot in rails, sidebars, and compact topbars
   */
  variant?: "card" | "subtle";
  /** Height tier: "sm" (28px), "md" (32px, default), "lg" (36px mobile). */
  size?: "sm" | "md" | "lg";
  /** Expand to fill available flex/block width. */
  fullWidth?: boolean;
  /** Clear non-empty value on Escape without closing enclosing modals (default true). */
  clearOnEscape?: boolean;
  /** Optional callback fired in addition to onChange("") when cleared via button or Escape. */
  onClear?: () => void;
  /** Optional right-side slot shown when the input is empty (e.g., Cmd+K hint). */
  trailing?: ReactNode;
  disabled?: boolean;
  autoFocus?: boolean;
  enterKeyHint?: "search" | "enter" | "done" | "go" | "next" | "previous" | "send";
  inputRef?: Ref<HTMLInputElement>;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  className?: string;
}

const VARIANT_CLASS = {
  card: "is-card",
  subtle: "is-subtle",
} as const;

const SIZE_CLASS = {
  sm: "is-sm",
  md: "is-md",
  lg: "is-lg",
} as const;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export function SearchField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  variant = "card",
  size = "md",
  fullWidth = false,
  clearOnEscape = true,
  onClear,
  trailing,
  disabled = false,
  autoFocus = false,
  enterKeyHint = "search",
  inputRef,
  onKeyDown,
  className,
}: SearchFieldProps) {
  const { L } = useI18n();
  const localRef = useRef<HTMLInputElement | null>(null);
  const iconSize = size === "sm" ? 13 : 14;
  const clearIconSize = size === "sm" ? 12 : 13;
  const clearLabel = L("清空搜索", "Clear search");

  const classes = [
    "srch-field",
    VARIANT_CLASS[variant],
    SIZE_CLASS[size],
    fullWidth ? "is-full" : "",
    disabled ? "is-disabled" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes}>
      <Search size={iconSize} className="srch-ic" aria-hidden="true" />
      <input
        ref={(node) => {
          localRef.current = node;
          assignRef(inputRef, node);
        }}
        type="text"
        className="srch-input"
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        enterKeyHint={enterKeyHint}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (shouldClearSearchOnEscape(e.key, value, isImeComposing(e), clearOnEscape)) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
            onClear?.();
            return;
          }
          onKeyDown?.(e);
        }}
      />
      {value ? (
        <button
          type="button"
          className="srch-clear"
          title={clearLabel}
          aria-label={clearLabel}
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onChange("");
            onClear?.();
            localRef.current?.focus();
          }}
        >
          <X size={clearIconSize} />
        </button>
      ) : (
        trailing ?? null
      )}
    </div>
  );
}
