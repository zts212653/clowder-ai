import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import {
  computeSelectPopoverPosition,
  filterSelectOptions,
  findInitialHighlightIndex,
  resolveSelectedOption,
  shouldShowSelectSearch,
  stepEnabledOptionIndex,
  type SelectOption,
} from "../lib/selectField";
import "./SelectField.css";

export type { SelectOption };

export interface SelectFieldProps<T extends string = string> {
  id?: string;
  value: T;
  onChange: (next: T) => void;
  options: readonly SelectOption<T>[];
  variant?: "filter" | "inset" | "field" | "action";
  defaultValue?: T;
  defaultLabel?: string;
  icon?: React.ReactNode;
  placeholder?: string;
  /** Overrides the trigger text while the menu keeps showing the option label. */
  triggerLabel?: string;
  /** Also report picking the current value again, for callers that reset related state. */
  notifyReselect?: boolean;
  /** Extra controls under the options, e.g. date inputs for a "custom" choice. */
  footer?: React.ReactNode;
  align?: "left" | "right";
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  fullWidth?: boolean;
  maxWidth?: number;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
}

const POP_MIN_WIDTH = 152;
const POP_MAX_WIDTH = 320;
const POP_EST_HEIGHT = 220;

interface SelectPopoverEventsArgs<T extends string> {
  open: boolean;
  showSearch: boolean;
  hasFooter: boolean;
  filteredOptions: SelectOption<T>[];
  value: T;
  kbIndex: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  popRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  setOpen: Dispatch<SetStateAction<boolean>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setKbIndex: Dispatch<SetStateAction<number>>;
  syncPosition: () => void;
  closeAndFocus: (returnFocus: boolean) => void;
  selectOption: (opt: SelectOption<T>) => void;
}

function dispatchSelectKeyDown<T extends string>(
  e: KeyboardEvent,
  filteredOptions: SelectOption<T>[],
  kbIndex: number,
  searchInput: HTMLInputElement | null,
  setKbIndex: Dispatch<SetStateAction<number>>,
  closeAndFocus: (returnFocus: boolean) => void,
  selectOption: (opt: SelectOption<T>) => void,
) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeAndFocus(true);
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    setKbIndex((prev) => stepEnabledOptionIndex(filteredOptions, prev, 1));
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    setKbIndex((prev) => stepEnabledOptionIndex(filteredOptions, prev, -1));
  } else if (e.key === "Home" && document.activeElement !== searchInput) {
    e.preventDefault();
    e.stopPropagation();
    const first = filteredOptions.findIndex((o) => !o.disabled);
    if (first >= 0) setKbIndex(first);
  } else if (e.key === "End" && document.activeElement !== searchInput) {
    e.preventDefault();
    e.stopPropagation();
    for (let i = filteredOptions.length - 1; i >= 0; i -= 1) {
      if (!filteredOptions[i].disabled) {
        setKbIndex(i);
        break;
      }
    }
  } else if (e.key === "Enter") {
    const active = kbIndex >= 0 ? filteredOptions[kbIndex] : undefined;
    if (active && !active.disabled) {
      e.preventDefault();
      e.stopPropagation();
      selectOption(active);
    }
  }
}

function useSelectPopoverEvents<T extends string>(a: SelectPopoverEventsArgs<T>) {
  useLayoutEffect(() => {
    if (a.open) a.syncPosition();
  }, [a.open, a.filteredOptions.length, a.hasFooter, a.syncPosition]);

  useEffect(() => {
    if (!a.open || !a.showSearch) return;
    const frame = requestAnimationFrame(() => a.searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [a.open, a.showSearch, a.searchRef]);

  useEffect(() => {
    if (!a.open) return;
    a.setKbIndex((prev) =>
      prev >= 0 && prev < a.filteredOptions.length && !a.filteredOptions[prev].disabled
        ? prev
        : findInitialHighlightIndex(a.filteredOptions, a.value),
    );
  }, [a.open, a.filteredOptions, a.value, a.setKbIndex]);

  useEffect(() => {
    if (!a.open || a.kbIndex < 0) return;
    a.listRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${a.kbIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [a.open, a.kbIndex, a.listRef]);

  useEffect(() => {
    if (!a.open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (a.triggerRef.current?.contains(target) || a.popRef.current?.contains(target)) return;
      a.setOpen(false);
      a.setQuery("");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.target instanceof Element && e.target.closest(".sf-footer")) {
        // Footer controls keep their own keys; tabbing past the last one closes the menu.
        if (e.key === "Tab") {
          requestAnimationFrame(() => {
            if (!a.popRef.current?.contains(document.activeElement)) a.closeAndFocus(true);
          });
        }
        return;
      }
      dispatchSelectKeyDown(e, a.filteredOptions, a.kbIndex, a.searchRef.current, a.setKbIndex, a.closeAndFocus, a.selectOption);
    };
    const onScroll = (e: Event) => {
      if (a.popRef.current && e.target instanceof Node && a.popRef.current.contains(e.target)) return;
      a.syncPosition();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", a.syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", a.syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [a.open, a.filteredOptions, a.kbIndex, a.closeAndFocus, a.selectOption, a.syncPosition, a.triggerRef, a.popRef, a.searchRef, a.setOpen, a.setQuery, a.setKbIndex]);
}

interface SelectFieldPopoverProps<T extends string> {
  listboxId: string;
  ariaLabel?: string;
  popRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  popPos: { top: number; left: number; minWidth: number };
  showSearch: boolean;
  query: string;
  resolvedSearchPlaceholder: string;
  resolvedEmptyText: string;
  filteredOptions: SelectOption<T>[];
  variant: "filter" | "inset" | "field" | "action";
  value: T;
  kbIndex: number;
  footer?: React.ReactNode;
  onQueryChange: (next: string) => void;
  onHoverIndex: (idx: number) => void;
  onSelectOption: (opt: SelectOption<T>) => void;
}

function SelectFieldSearchBar({
  searchRef,
  query,
  placeholder,
  onQueryChange,
}: {
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  placeholder: string;
  onQueryChange: (next: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="sf-search">
      <Search size={12} className="sf-search-ic" aria-hidden="true" />
      <input
        ref={searchRef}
        type="text"
        className="sf-search-input"
        value={query}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onQueryChange(e.target.value)}
      />
      {query ? (
        <button
          type="button"
          className="sf-search-clear"
          aria-label={L("清空搜索", "Clear search")}
          onClick={() => {
            onQueryChange("");
            searchRef.current?.focus();
          }}
        >
          <X size={11} />
        </button>
      ) : (
        <span className="sf-kbd" aria-hidden="true">
          ↑↓
        </span>
      )}
    </div>
  );
}

function SelectFieldPopover<T extends string>(p: SelectFieldPopoverProps<T>) {
  const { L } = useI18n();
  return createPortal(
    <div
      ref={p.popRef}
      id={p.listboxId}
      className="sf-pop"
      role="listbox"
      aria-label={p.ariaLabel || L("选择项", "Options")}
      style={{ top: p.popPos.top, left: p.popPos.left, minWidth: p.popPos.minWidth }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {p.showSearch && (
        <SelectFieldSearchBar
          searchRef={p.searchRef}
          query={p.query}
          placeholder={p.resolvedSearchPlaceholder}
          onQueryChange={p.onQueryChange}
        />
      )}
      <div ref={p.listRef} className="sf-list pop-scroll">
        {p.filteredOptions.length === 0 ? (
          <div className="sf-empty">{p.resolvedEmptyText}</div>
        ) : (
          p.filteredOptions.map((opt, idx) => {
            const isSelected = p.variant !== "action" && opt.value === p.value;
            const isKb = idx === p.kbIndex;
            return (
              <button
                key={`${opt.value}-${idx}`}
                type="button"
                role="option"
                data-opt-idx={idx}
                aria-selected={isSelected}
                disabled={opt.disabled}
                className={`sf-opt${isSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}`}
                onMouseEnter={() => {
                  if (!opt.disabled) p.onHoverIndex(idx);
                }}
                onClick={() => p.onSelectOption(opt)}
              >
                <span className="sf-opt-label" title={opt.label}>
                  {opt.label}
                </span>
                <span className="sf-opt-right">
                  {opt.count !== undefined && <span className="sf-opt-meta">{opt.count}</span>}
                  {opt.count === undefined && opt.sub && <span className="sf-opt-meta">{opt.sub}</span>}
                  {p.variant !== "action" && (
                    <span className="sf-opt-check" aria-hidden="true">
                      {isSelected && <Check size={13} />}
                    </span>
                  )}
                </span>
              </button>
            );
          })
        )}
      </div>
      {p.footer && <div className="sf-footer">{p.footer}</div>}
    </div>,
    document.body,
  );
}

interface SelectFieldTriggerProps {
  triggerRef: RefObject<HTMLButtonElement | null>;
  id?: string;
  listboxId: string;
  variant: "filter" | "inset" | "field" | "action";
  open: boolean;
  isFiltered: boolean;
  isDefaultInset: boolean;
  fullWidth: boolean;
  maxWidth?: number;
  disabled: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  icon?: React.ReactNode;
  displayLabel: string;
  selectedSub?: string;
  onClick: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onClear: (e: ReactMouseEvent<HTMLSpanElement>) => void;
}

function SelectFieldTrigger(p: SelectFieldTriggerProps) {
  const { L } = useI18n();
  const variantCls =
    p.variant === "filter" ? "is-filter" : p.variant === "inset" ? "is-inset" : p.variant === "field" ? "is-field" : "is-action";
  const triggerCls = [
    "sf-trigger",
    variantCls,
    p.open ? "is-open" : "",
    p.isFiltered ? "is-filtered" : "",
    p.isDefaultInset ? "is-muted" : "",
    p.fullWidth || p.variant === "field" ? "is-full" : "",
    p.className || "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      ref={p.triggerRef}
      id={p.id}
      type="button"
      className={triggerCls}
      style={p.maxWidth ? { maxWidth: p.maxWidth } : undefined}
      disabled={p.disabled}
      aria-haspopup="listbox"
      aria-expanded={p.open}
      aria-controls={p.open ? p.listboxId : undefined}
      aria-label={p.ariaLabel}
      title={p.title ?? p.displayLabel}
      onClick={p.onClick}
      onKeyDown={p.onKeyDown}
    >
      {p.icon ? (
        <span className="sf-trigger-ico" aria-hidden="true">
          {p.icon}
        </span>
      ) : (
        p.isFiltered && <span className="sf-active-dot" aria-hidden="true" />
      )}
      <span className="sf-trigger-main">
        <span className="sf-trigger-label">{p.displayLabel}</span>
        {p.variant === "field" && p.selectedSub && <span className="sf-trigger-sub">{p.selectedSub}</span>}
      </span>
      {p.isFiltered ? (
        <span
          className="sf-clear-btn"
          role="button"
          tabIndex={-1}
          aria-label={L("清除筛选", "Clear filter")}
          title={L("清除筛选", "Clear filter")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={p.onClear}
        >
          <X size={11} />
        </span>
      ) : (
        <span className="sf-caret" aria-hidden="true">
          <ChevronDown size={12} />
        </span>
      )}
    </button>
  );
}

interface SelectControllerArgs<T extends string> {
  value: T;
  onChange: (next: T) => void;
  options: readonly SelectOption<T>[];
  variant: "filter" | "inset" | "field" | "action";
  align?: "left" | "right";
  searchable?: boolean;
  notifyReselect?: boolean;
  hasFooter: boolean;
}

function useSelectController<T extends string>(a: SelectControllerArgs<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [kbIndex, setKbIndex] = useState(-1);
  const [popPos, setPopPos] = useState({ top: 0, left: 0, minWidth: POP_MIN_WIDTH });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const resolvedAlign = a.align ?? (a.variant === "inset" ? "right" : "left");
  const showSearch = shouldShowSelectSearch(a.options.length, a.searchable);
  const selectedOption = useMemo(
    () => (a.variant === "action" ? undefined : resolveSelectedOption(a.options, a.value)),
    [a.options, a.value, a.variant],
  );
  const filteredOptions = useMemo(
    () => (showSearch ? filterSelectOptions(a.options, query) : a.options.slice()),
    [a.options, query, showSearch],
  );

  const syncPosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const desiredMin = Math.min(Math.max(rect.width, POP_MIN_WIDTH), POP_MAX_WIDTH);
    const popEl = popRef.current;
    const popW = popEl ? Math.max(popEl.offsetWidth, desiredMin) : desiredMin;
    const popH = popEl ? popEl.offsetHeight : POP_EST_HEIGHT;
    const next = computeSelectPopoverPosition(rect, popW, popH, { width: window.innerWidth, height: window.innerHeight }, resolvedAlign);
    setPopPos({ top: next.top, left: next.left, minWidth: desiredMin });
  }, [resolvedAlign]);

  const closeAndFocus = useCallback((returnFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (returnFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const selectOption = useCallback(
    (opt: SelectOption<T>) => {
      if (opt.disabled) return;
      if (a.variant === "action" || a.notifyReselect || opt.value !== a.value) a.onChange(opt.value);
      if (opt.keepOpen) {
        requestAnimationFrame(() => popRef.current?.querySelector<HTMLElement>(".sf-footer input")?.focus());
        return;
      }
      closeAndFocus(true);
    },
    [closeAndFocus, a.onChange, a.notifyReselect, a.value, a.variant],
  );

  useSelectPopoverEvents({
    open, showSearch, hasFooter: a.hasFooter, filteredOptions, value: a.value, kbIndex,
    triggerRef, popRef, listRef, searchRef, setOpen, setQuery, setKbIndex,
    syncPosition, closeAndFocus, selectOption,
  });

  const openMenu = () => {
    setQuery("");
    setKbIndex(findInitialHighlightIndex(a.options, a.value));
    setOpen(true);
  };

  return { open, setOpen, query, setQuery, kbIndex, setKbIndex, popPos, triggerRef, popRef, listRef, searchRef, showSearch, selectedOption, filteredOptions, closeAndFocus, selectOption, openMenu };
}

export function SelectField<T extends string = string>(props: SelectFieldProps<T>) {
  const { L } = useI18n();
  const variant = props.variant ?? "filter";
  const disabled = props.disabled ?? false;
  const fullWidth = props.fullWidth ?? false;
  const listboxId = useId();
  const ctrl = useSelectController({
    value: props.value,
    onChange: props.onChange,
    options: props.options,
    variant,
    align: props.align,
    searchable: props.searchable,
    notifyReselect: props.notifyReselect,
    hasFooter: Boolean(props.footer),
  });

  const isAtDefault = props.defaultValue !== undefined && props.value === props.defaultValue;
  const isFiltered = variant === "filter" && props.defaultValue !== undefined && !isAtDefault;
  const isDefaultInset =
    variant === "inset" && (isAtDefault || !ctrl.selectedOption);
  const displayLabel =
    variant === "action"
      ? props.placeholder || L("选择…", "Select…")
      : isAtDefault && props.defaultLabel
        ? props.defaultLabel
        : ctrl.selectedOption?.label ?? props.placeholder ?? String(props.value);

  return (
    <>
      <SelectFieldTrigger
        triggerRef={ctrl.triggerRef}
        id={props.id}
        listboxId={listboxId}
        variant={variant}
        open={ctrl.open}
        isFiltered={isFiltered}
        isDefaultInset={isDefaultInset}
        fullWidth={fullWidth}
        maxWidth={props.maxWidth}
        disabled={disabled}
        ariaLabel={props.ariaLabel}
        title={props.title}
        className={props.className}
        icon={props.icon}
        displayLabel={props.triggerLabel ?? displayLabel}
        selectedSub={ctrl.selectedOption?.sub}
        onClick={() => {
          if (disabled) return;
          if (ctrl.open) ctrl.closeAndFocus(false);
          else ctrl.openMenu();
        }}
        onKeyDown={(e) => {
          if (disabled || ctrl.open) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            ctrl.openMenu();
          }
        }}
        onClear={(e) => {
          e.stopPropagation();
          e.preventDefault();
          if (disabled || props.defaultValue === undefined) return;
          ctrl.setOpen(false);
          ctrl.setQuery("");
          props.onChange(props.defaultValue);
        }}
      />

      {ctrl.open && (
        <SelectFieldPopover
          listboxId={listboxId}
          ariaLabel={props.ariaLabel}
          popRef={ctrl.popRef}
          listRef={ctrl.listRef}
          searchRef={ctrl.searchRef}
          popPos={ctrl.popPos}
          showSearch={ctrl.showSearch}
          query={ctrl.query}
          resolvedSearchPlaceholder={props.searchPlaceholder ?? L("筛选选项…", "Filter options…")}
          resolvedEmptyText={props.emptyText ?? L("没有匹配项", "No matching options")}
          filteredOptions={ctrl.filteredOptions}
          variant={variant}
          value={props.value}
          kbIndex={ctrl.kbIndex}
          footer={props.footer}
          onQueryChange={(next) => {
            ctrl.setQuery(next);
            ctrl.setKbIndex(0);
          }}
          onHoverIndex={ctrl.setKbIndex}
          onSelectOption={ctrl.selectOption}
        />
      )}
    </>
  );
}
