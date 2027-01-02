import { Search } from "lucide-react";
import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { RelayHostState } from "../../lib/relayClient";
import { SearchField } from "../../ui/SearchField";
import { MobileHostPill } from "./MobileTabChrome";
import "./MobileWeChatChrome.css";

export interface MobileWxTabDef<T extends string> {
  id: T;
  label: string;
  dot?: "active" | "attn";
}

export function MobileWxHeader<T extends string>({
  tabs,
  activeTab,
  tabListLabel,
  activeHost,
  hostConnecting,
  searchOpen,
  searchQuery,
  searchPlaceholder,
  searchAriaLabel,
  searchInputRef,
  rightAction,
  L,
  onSelectTab,
  onSearchChange,
  onCloseSearch,
  onOpenDevices,
}: {
  tabs: readonly MobileWxTabDef<T>[];
  activeTab: T;
  tabListLabel: string;
  activeHost: RelayHostState | undefined;
  hostConnecting: boolean;
  searchOpen: boolean;
  searchQuery: string;
  searchPlaceholder: string;
  searchAriaLabel: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  rightAction?: ReactNode;
  L: (zh: string, en: string) => string;
  onSelectTab: (next: T) => void;
  onSearchChange: (next: string) => void;
  onCloseSearch: () => void;
  onOpenDevices: () => void;
}) {
  if (searchOpen && activeHost) {
    return (
      <div className="m-wx-inline-search">
        <div className="m-wx-inline-search-field">
          <SearchField
            inputRef={searchInputRef}
            value={searchQuery}
            onChange={onSearchChange}
            variant="card"
            size="md"
            fullWidth
            placeholder={searchPlaceholder}
            ariaLabel={searchAriaLabel}
          />
        </div>
        <button type="button" className="m-wx-cancel-btn" onClick={onCloseSearch}>
          {L("取消", "Cancel")}
        </button>
      </div>
    );
  }
  return (
    <header className="m-wx-header">
      <div className="m-wx-top-tabs" role="tablist" aria-label={tabListLabel}>
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={activeTab === t.id}
            className={`m-wx-top-tab${activeTab === t.id ? " is-active" : ""}`}
            onClick={() => onSelectTab(t.id)}
          >
            <span>{t.label}</span>
            {t.dot && (
              <span
                className={`m-wx-tab-dot${t.dot === "attn" ? " is-attn" : ""}`}
                aria-hidden="true"
              />
            )}
          </button>
        ))}
      </div>
      <div className="m-wx-hdr-right">
        <MobileHostPill
          activeHost={activeHost}
          hostConnecting={hostConnecting}
          variant="inline"
          L={L}
          onOpenDevices={onOpenDevices}
        />
        {rightAction}
      </div>
    </header>
  );
}

export function MobileWxScrollSearch({
  L,
  onOpen,
}: {
  L: (zh: string, en: string) => string;
  onOpen: () => void;
}) {
  return (
    <div className="m-wx-scroll-search">
      <button type="button" className="m-wx-scroll-search-btn" onClick={onOpen}>
        <Search size={14} strokeWidth={2} />
        <span>{L("搜索", "Search")}</span>
      </button>
    </div>
  );
}

export function useLongPress<T>(onLongPress?: (target: T) => void, delayMs = 460) {
  const timerRef = useRef<number | null>(null);
  const firedRef = useRef(false);
  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  useEffect(() => clear, [clear]);

  const start = useCallback(
    (target: T) => {
      if (!onLongPress) return;
      firedRef.current = false;
      clear();
      timerRef.current = window.setTimeout(() => {
        firedRef.current = true;
        onLongPress(target);
      }, delayMs);
    },
    [clear, delayMs, onLongPress],
  );
  const consume = useCallback(() => {
    if (!firedRef.current) return false;
    firedRef.current = false;
    return true;
  }, []);
  return { start, clear, consume };
}
