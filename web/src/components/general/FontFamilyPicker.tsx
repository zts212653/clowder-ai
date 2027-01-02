import "../../ui/SelectField.css";
import "./FontFamilyPicker.css";
import { Check, ChevronDown, RefreshCw, RotateCcw, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  buildFontPickerGroups,
  detectFontAvailable,
  formatFontLabels,
  resolveFontDisplayLabel,
  supportsBrowserLocalFontsAPI,
  type FontCatalogEntry,
  type FontCatalogSnapshot,
} from "../../lib/fontCatalog";
import { normalizeFontFamily, resolveFontBodyStack, resolveFontCodeStack } from "../../lib/fontPrefs";
import { useI18n } from "../../lib/i18n";
import { computeSelectPopoverPosition } from "../../lib/selectField";

export interface FontFamilyPickerProps {
  mode: "body" | "code";
  value: string;
  title: string;
  hint: string;
  catalog: FontCatalogSnapshot | null;
  loading: boolean;
  localFontsNotice: string | null;
  onEnsureCatalog: () => void;
  onRefreshCatalog: () => void;
  onLoadBrowserLocalFonts: () => void;
  onChange: (nextFamily: string) => void;
}

interface PickerOptionItem {
  kind: "default" | "custom" | "font";
  key: string;
  family: string;
  primary: string;
  secondary?: string;
  monospace?: boolean;
  detected?: boolean;
  groupTitle?: string;
}

const POP_WIDTH = 328;
const POP_EST_HEIGHT = 360;
const PREVIEW_DEBOUNCE_MS = 80;

function buildFlatOptions(
  mode: "body" | "code",
  query: string,
  catalog: FontCatalogSnapshot | null,
  locale: "zh-CN" | "en",
  L: (zh: string, en: string) => string,
): PickerOptionItem[] {
  const entries: readonly FontCatalogEntry[] = catalog?.fonts ?? [];
  const trimmed = normalizeFontFamily(query);
  const qLower = trimmed.toLowerCase();
  const out: PickerOptionItem[] = [];

  if (
    !qLower ||
    L("系统默认", "system default").toLowerCase().includes(qLower) ||
    "default".includes(qLower) ||
    "system".includes(qLower)
  ) {
    out.push({
      kind: "default",
      key: "__default__",
      family: "",
      primary: L("系统默认", "System default"),
      secondary: mode === "code" ? L("默认等宽栈", "Default mono stack") : L("默认系统黑体栈", "Default UI stack"),
    });
  }

  const groups = buildFontPickerGroups(entries, trimmed, mode, locale);
  for (const g of groups) {
    g.items.forEach((entry, idx) => {
      const labels = formatFontLabels(entry, locale);
      out.push({
        kind: "font",
        key: `${g.id}:${entry.family}`,
        family: entry.family,
        primary: labels.primary,
        secondary: labels.secondary,
        monospace: entry.monospace,
        groupTitle: idx === 0 ? g.title : undefined,
      });
    });
  }

  const exactMatch =
    trimmed !== "" &&
    entries.some(
      (e) =>
        e.family.toLowerCase() === qLower ||
        (e.displayName !== undefined && e.displayName.toLowerCase() === qLower),
    );
  if (trimmed && !exactMatch) {
    out.push({
      kind: "custom",
      key: `__custom__:${qLower}`,
      family: trimmed,
      primary: L(`使用 “${trimmed}”`, `Use “${trimmed}”`),
      detected: detectFontAvailable(trimmed),
      groupTitle: groups.length > 0 ? L("手动输入", "Custom family") : undefined,
    });
  }
  return out;
}

function FontPreviewStrip({
  mode,
  previewFamily,
  previewLabel,
}: {
  mode: "body" | "code";
  previewFamily: string;
  previewLabel: string;
}) {
  const { L } = useI18n();
  const stack =
    mode === "code" ? resolveFontCodeStack(previewFamily) : resolveFontBodyStack(previewFamily);
  const sample =
    mode === "code"
      ? L('const cat = "猫咖"; // 0O 1lI != =>', 'const cat = "Clowder"; // 0O 1lI != =>')
      : L("猫咖 Clowder · 敏捷的棕色狐狸 0123456789", "Clowder · The quick brown fox 0123456789");

  return (
    <div className="fp-preview" aria-live="polite">
      <div className="fp-preview-head">
        <span>{L("实时预览", "Live preview")}</span>
        <span className="fp-preview-name" title={previewLabel}>
          {previewLabel}
        </span>
      </div>
      <div
        className={`fp-preview-sample${mode === "code" ? " is-code" : ""}`}
        style={{ fontFamily: stack }}
      >
        {sample}
      </div>
    </div>
  );
}

function FontPopoverFooter({
  catalog,
  loading,
  localFontsNotice,
  onRefreshCatalog,
  onLoadBrowserLocalFonts,
}: {
  catalog: FontCatalogSnapshot | null;
  loading: boolean;
  localFontsNotice: string | null;
  onRefreshCatalog: () => void;
  onLoadBrowserLocalFonts: () => void;
}) {
  const { L } = useI18n();
  const count = catalog?.fonts.length ?? 0;
  const canQueryLocal = catalog?.source === "browser-probe" && supportsBrowserLocalFontsAPI();

  const statusText = loading
    ? L("正在扫描本机字体…", "Scanning local fonts…")
    : catalog?.source === "desktop"
      ? L(`共 ${count} 种系统字体`, `${count} system fonts`)
      : catalog?.source === "local-fonts-api"
        ? L(`已加载 ${count} 种本机字体`, `${count} local fonts loaded`)
        : L(`检测到 ${count} 种常用字体 · 支持手填`, `${count} common fonts · or type any name`);

  return (
    <>
      <div className="fp-foot">
        <span className="fp-foot-text" title={statusText}>
          {statusText}
        </span>
        {catalog?.source === "desktop" && (
          <button type="button" className="fp-foot-btn" disabled={loading} onClick={onRefreshCatalog}>
            <RefreshCw size={11} aria-hidden="true" />
            <span>{L("刷新", "Refresh")}</span>
          </button>
        )}
        {canQueryLocal && (
          <button
            type="button"
            className="fp-foot-btn"
            disabled={loading}
            onClick={onLoadBrowserLocalFonts}
          >
            <span>{L("加载全部字体", "Load all fonts")}</span>
          </button>
        )}
      </div>
      {localFontsNotice && <div className="fp-foot-note">{localFontsNotice}</div>}
    </>
  );
}

function FontOptionList({
  items,
  value,
  activeIndex,
  listRef,
  onHover,
  onCommit,
}: {
  items: PickerOptionItem[];
  value: string;
  activeIndex: number;
  listRef: React.RefObject<HTMLDivElement | null>;
  onHover: (idx: number) => void;
  onCommit: (family: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div ref={listRef} className="sf-list fp-list pop-scroll">
      {items.length === 0 ? (
        <div className="sf-empty">{L("未找到匹配字体", "No matching fonts")}</div>
      ) : (
        items.map((item, idx) => {
          const isSelected = item.family.toLowerCase() === value.toLowerCase();
          return (
            <div key={item.key}>
              {item.groupTitle && <div className="fp-group-head">{item.groupTitle}</div>}
              <button
                type="button"
                role="option"
                data-fp-idx={idx}
                aria-selected={isSelected}
                className={`sf-opt${isSelected ? " is-selected" : ""}${idx === activeIndex ? " is-kb" : ""}`}
                onMouseEnter={() => onHover(idx)}
                onClick={() => onCommit(item.family)}
              >
                <span className="fp-opt-main">
                  <span className="fp-opt-primary" title={item.primary}>
                    {item.primary}
                  </span>
                  {item.secondary && (
                    <span className="fp-opt-sub" title={item.secondary}>
                      {item.secondary}
                    </span>
                  )}
                </span>
                <span className="sf-opt-right">
                  {item.kind === "custom" && (
                    <span className={`fp-custom-badge${item.detected ? " is-ok" : ""}`}>
                      {item.detected ? L("本机已安装", "Installed") : L("按名尝试", "Try name")}
                    </span>
                  )}
                  {item.kind === "font" && item.monospace && (
                    <span className="fp-mono-tag">Mono</span>
                  )}
                  <span className="sf-opt-check" aria-hidden="true">
                    {isSelected && <Check size={13} />}
                  </span>
                </span>
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

function FontPickerPopover({
  listboxId,
  title,
  mode,
  value,
  catalog,
  loading,
  localFontsNotice,
  triggerRef,
  onClose,
  onCommit,
  onRefreshCatalog,
  onLoadBrowserLocalFonts,
}: {
  listboxId: string;
  title: string;
  mode: "body" | "code";
  value: string;
  catalog: FontCatalogSnapshot | null;
  loading: boolean;
  localFontsNotice: string | null;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  onClose: (returnFocus: boolean) => void;
  onCommit: (family: string) => void;
  onRefreshCatalog: () => void;
  onLoadBrowserLocalFonts: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [previewFamily, setPreviewFamily] = useState(value);
  const [popPos, setPopPos] = useState({ top: 0, left: 0 });
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const items = useMemo(
    () => buildFlatOptions(mode, query, catalog, resolvedLocale, L),
    [mode, query, catalog, resolvedLocale, L],
  );

  const syncPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popW = Math.min(POP_WIDTH, window.innerWidth - 16);
    const popH = popRef.current ? popRef.current.offsetHeight : POP_EST_HEIGHT;
    const next = computeSelectPopoverPosition(
      rect,
      popW,
      popH,
      { width: window.innerWidth, height: window.innerHeight },
      "right",
    );
    setPopPos({ top: next.top, left: next.left });
  }, [triggerRef]);

  useLayoutEffect(syncPosition, [items.length, localFontsNotice, syncPosition]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const idx = items.findIndex((item) => item.family.toLowerCase() === value.toLowerCase());
    setActiveIndex(idx >= 0 ? idx : 0);
  }, [items, value]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-fp-idx="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  // Debounce single-line preview so fast pointer sweeps never touch intermediate fonts.
  useEffect(() => {
    const target = items[activeIndex]?.family ?? value;
    if (target === value) {
      setPreviewFamily(target);
      return;
    }
    const timer = window.setTimeout(() => setPreviewFamily(target), PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [activeIndex, items, value]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !popRef.current?.contains(target)) {
        onClose(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        if (items.length > 0) setActiveIndex((prev) => (prev + delta + items.length) % items.length);
      } else if (e.key === "Enter" && items[activeIndex]) {
        e.preventDefault();
        e.stopPropagation();
        onCommit(items[activeIndex].family);
      }
    };
    const onScroll = (e: Event) => {
      if (!popRef.current?.contains(e.target as Node)) syncPosition();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [items, activeIndex, triggerRef, onClose, onCommit, syncPosition]);

  const previewLabel = previewFamily
    ? resolveFontDisplayLabel(previewFamily, catalog?.fonts ?? [], resolvedLocale)
    : L("系统默认", "System default");

  return createPortal(
    <div
      ref={popRef}
      id={listboxId}
      className="sf-pop fp-pop"
      role="listbox"
      aria-label={title}
      style={{ top: popPos.top, left: popPos.left }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="sf-search">
        <Search size={12} className="sf-search-ic" aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="sf-search-input"
          value={query}
          placeholder={L("搜索中英文名，或输入本机字体…", "Search fonts or type a font name…")}
          aria-label={L("搜索或输入字体名称", "Search or enter a font family")}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
        />
        {query ? (
          <button
            type="button"
            className="sf-search-clear"
            aria-label={L("清空搜索", "Clear search")}
            onClick={() => {
              setQuery("");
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

      <FontPreviewStrip mode={mode} previewFamily={previewFamily} previewLabel={previewLabel} />

      <FontOptionList
        items={items}
        value={value}
        activeIndex={activeIndex}
        listRef={listRef}
        onHover={setActiveIndex}
        onCommit={onCommit}
      />

      <FontPopoverFooter
        catalog={catalog}
        loading={loading}
        localFontsNotice={localFontsNotice}
        onRefreshCatalog={onRefreshCatalog}
        onLoadBrowserLocalFonts={onLoadBrowserLocalFonts}
      />
    </div>,
    document.body,
  );
}

export function FontFamilyPicker(props: FontFamilyPickerProps) {
  const { L, resolvedLocale } = useI18n();
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closeAndFocus = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const openMenu = useCallback(() => {
    props.onEnsureCatalog();
    setOpen(true);
  }, [props]);

  const commitFamily = useCallback(
    (family: string) => {
      props.onChange(family);
      closeAndFocus(true);
    },
    [props, closeAndFocus],
  );

  const displayLabel = props.value
    ? resolveFontDisplayLabel(props.value, props.catalog?.fonts ?? [], resolvedLocale)
    : L("系统默认", "System default");

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      openMenu();
    }
  };

  return (
    <div className="general-inset-row">
      <div className="general-row-copy">
        <div className="general-row-inline">
          <span className="general-row-title">{props.title}</span>
          <span className="general-row-hint">{props.hint}</span>
        </div>
      </div>

      <div className="fp-row-ctrl">
        {props.value && (
          <button
            type="button"
            className="fp-reset-btn"
            aria-label={L(`恢复${props.title}为系统默认`, `Reset ${props.title} to default`)}
            title={L("恢复系统默认", "Reset to system default")}
            onClick={() => props.onChange("")}
          >
            <RotateCcw size={12} />
          </button>
        )}
        <button
          ref={triggerRef}
          type="button"
          className={`sf-trigger is-inset fp-trigger${open ? " is-open" : ""}${!props.value ? " is-muted" : ""}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-label={props.title}
          title={props.value || displayLabel}
          onClick={() => (open ? closeAndFocus(false) : openMenu())}
          onKeyDown={onTriggerKeyDown}
        >
          <span className="sf-trigger-main">
            <span className="sf-trigger-label">{displayLabel}</span>
          </span>
          <span className="sf-caret" aria-hidden="true">
            <ChevronDown size={12} />
          </span>
        </button>
      </div>

      {open && (
        <FontPickerPopover
          listboxId={listboxId}
          title={props.title}
          mode={props.mode}
          value={props.value}
          catalog={props.catalog}
          loading={props.loading}
          localFontsNotice={props.localFontsNotice}
          triggerRef={triggerRef}
          onClose={closeAndFocus}
          onCommit={commitFamily}
          onRefreshCatalog={props.onRefreshCatalog}
          onLoadBrowserLocalFonts={props.onLoadBrowserLocalFonts}
        />
      )}
    </div>
  );
}
