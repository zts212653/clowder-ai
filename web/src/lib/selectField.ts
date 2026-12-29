export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  /** Subtle secondary label shown right-aligned inside the menu and field trigger. */
  sub?: string;
  /** Tabular count shown right-aligned inside the menu (e.g. usage counts). */
  count?: number | string;
  /** Disabled options are visible but skipped by keyboard navigation and clicks. */
  disabled?: boolean;
  /** Keeps the menu open after picking and moves focus into the footer controls it reveals. */
  keepOpen?: boolean;
  /** Optional extra search keywords. */
  keywords?: string;
}

export interface SelectAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export const DEFAULT_SELECT_SEARCH_THRESHOLD = 7;

export function shouldShowSelectSearch(
  optionCount: number,
  searchable?: boolean,
): boolean {
  if (typeof searchable === "boolean") {
    return searchable;
  }
  return optionCount >= DEFAULT_SELECT_SEARCH_THRESHOLD;
}

export function filterSelectOptions<T extends string>(
  options: readonly SelectOption<T>[],
  query: string,
): SelectOption<T>[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return options.slice();
  }
  return options.filter((opt) => {
    if (opt.label.toLowerCase().includes(q)) return true;
    if (opt.sub && opt.sub.toLowerCase().includes(q)) return true;
    if (opt.keywords && opt.keywords.toLowerCase().includes(q)) return true;
    if (opt.value.toLowerCase().includes(q)) return true;
    return false;
  });
}

export function resolveSelectedOption<T extends string>(
  options: readonly SelectOption<T>[],
  value: T,
): SelectOption<T> | undefined {
  return options.find((opt) => opt.value === value);
}

export function findInitialHighlightIndex<T extends string>(
  options: readonly SelectOption<T>[],
  value: T,
): number {
  const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
  if (selectedIdx >= 0) return selectedIdx;
  return options.findIndex((opt) => !opt.disabled);
}

export function stepEnabledOptionIndex<T extends string>(
  options: readonly SelectOption<T>[],
  currentIndex: number,
  delta: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  const start = currentIndex >= 0 && currentIndex < len ? currentIndex : delta > 0 ? -1 : 0;
  for (let i = 1; i <= len; i += 1) {
    const idx = (start + delta * i + len) % len;
    if (!options[idx].disabled) {
      return idx;
    }
  }
  return -1;
}

export function computeSelectPopoverPosition(
  anchor: SelectAnchorRect,
  popWidth: number,
  popHeight: number,
  viewport: { width: number; height: number },
  align: "left" | "right" = "left",
  gap = 5,
  margin = 8,
): { top: number; left: number; placement: "bottom" | "top" } {
  const spaceBelow = viewport.height - anchor.bottom - margin;
  const spaceAbove = anchor.top - margin;
  const placement: "bottom" | "top" =
    spaceBelow >= popHeight + gap || spaceBelow >= spaceAbove ? "bottom" : "top";

  const rawTop =
    placement === "bottom" ? anchor.bottom + gap : anchor.top - popHeight - gap;
  const maxTop = Math.max(margin, viewport.height - popHeight - margin);
  const top = Math.max(margin, Math.min(rawTop, maxTop));

  const rawLeft = align === "right" ? anchor.right - popWidth : anchor.left;
  const maxLeft = Math.max(margin, viewport.width - popWidth - margin);
  const left = Math.max(margin, Math.min(rawLeft, maxLeft));

  return { top, left, placement };
}
