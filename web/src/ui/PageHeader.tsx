import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref } from "react";
import "./PageHeader.css";

export interface PageHeaderProps {
  title: string;
  /** Primary switch placed right after the title, normally a `<PageHeaderTabs />`. */
  tabs?: ReactNode;
  /** Quiet status shown in the switch position when a page has no tabs. */
  meta?: ReactNode;
  /** Right-aligned filters and actions. */
  children?: ReactNode;
  /** Lets a page keep one mounted header while its panels portal their own actions into it. */
  actionsRef?: Ref<HTMLDivElement>;
}

/** Single-row header shared by every full-page workspace view. */
export function PageHeader({ title, tabs, meta, children, actionsRef }: PageHeaderProps) {
  return (
    <header className="page-head">
      <span className="page-head-title">{title}</span>
      {tabs}
      {meta != null && <span className="page-head-meta">{meta}</span>}
      <div className="page-head-actions" ref={actionsRef}>{children}</div>
    </header>
  );
}

export interface PageHeaderTab<T extends string> {
  id: T;
  label: string;
  count?: number;
  title?: string;
}

export interface PageHeaderTabsProps<T extends string> {
  ariaLabel: string;
  items: readonly PageHeaderTab<T>[];
  value: T;
  onChange: (next: T) => void;
  /** Links tabs to panels as `${idPrefix}-tab-${id}` / `${idPrefix}-panel-${id}`. */
  idPrefix?: string;
}

const TAB_STEP: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1 };

export function PageHeaderTabs<T extends string>({ ariaLabel, items, value, onChange, idPrefix }: PageHeaderTabsProps<T>) {
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const last = items.length - 1;
    const current = items.findIndex((item) => item.id === value);
    const next =
      e.key === "Home" ? 0 : e.key === "End" ? last : e.key in TAB_STEP ? (current + TAB_STEP[e.key] + items.length) % items.length : -1;
    if (next < 0) return;
    e.preventDefault();
    onChange(items[next].id);
    e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
  return (
    <div className="seg page-head-tabs" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            id={idPrefix && `${idPrefix}-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={idPrefix && active ? `${idPrefix}-panel-${item.id}` : undefined}
            tabIndex={active ? 0 : -1}
            title={item.title}
            className={`seg-btn${active ? " is-active" : ""}`}
            onClick={() => onChange(item.id)}
          >
            <span className="page-head-tab-label" data-label={item.label}>{item.label}</span>
            {!!item.count && <span className="page-head-count">{item.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
