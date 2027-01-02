import { ChevronDown, Laptop, Monitor } from "lucide-react";
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LocalHostIdentity } from "../lib/desktopHostSync";
import { useI18n } from "../lib/i18n";
import type { RelayHostState } from "../lib/relayClient";
import "./HostSwitcher.css";

const HostSwitcherPopover = lazy(() =>
  import("./HostSwitcherPopover").then((m) => ({ default: m.HostSwitcherPopover })),
);

const POPOVER_WIDTH_PX = 288;
const POPOVER_MARGIN_PX = 8;

interface HostSwitcherProps {
  activeHostId: string;
  activeHostName: string;
  isRemoteHost: boolean;
  localHost: LocalHostIdentity;
  hosts: RelayHostState[];
  countByHost: Record<string, number>;
  otherHostsCount: number;
  shortcutLabel: string;
  variant?: "icon" | "sidebar";
  onSelectHost: (hostId: string) => void;
  onManageDevices: () => void;
}

export function HostSwitcher(props: HostSwitcherProps) {
  const {
    activeHostId, activeHostName, isRemoteHost, localHost, hosts,
    countByHost, otherHostsCount, shortcutLabel, variant = "icon",
    onSelectHost, onManageDevices,
  } = props;
  const { L } = useI18n();
  const isIcon = variant === "icon";
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 42, left: 12 });

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const rawLeft = isIcon ? rect.right - POPOVER_WIDTH_PX : rect.left;
      const maxLeft = Math.max(POPOVER_MARGIN_PX, window.innerWidth - POPOVER_WIDTH_PX - POPOVER_MARGIN_PX);
      setPos({
        top: Math.round(rect.bottom + 6),
        left: Math.max(POPOVER_MARGIN_PX, Math.min(Math.round(rawLeft), maxLeft)),
      });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, isIcon]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || popRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const pendingNote =
    otherHostsCount > 0
      ? L(` · 其他设备 ${otherHostsCount} 条待办`, ` · ${otherHostsCount} pending elsewhere`)
      : "";
  const triggerTitle = isRemoteHost
    ? L(`远端设备：${activeHostName}${pendingNote}（${shortcutLabel}）`, `Remote: ${activeHostName}${pendingNote} (${shortcutLabel})`)
    : hosts.length > 0
      ? L(`我的设备：${activeHostName}${pendingNote}（${shortcutLabel}）`, `My devices: ${activeHostName}${pendingNote} (${shortcutLabel})`)
      : L(`我的设备 · ${activeHostName}`, `My devices · ${activeHostName}`);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`host-switcher-btn${isIcon ? " is-icon" : " is-sidebar"}${isRemoteHost ? " is-remote" : ""}${open ? " is-open" : ""}`}
        data-no-drag="true"
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      >
        {isIcon ? (
          <>
            {isRemoteHost
              ? <Monitor size={14.5} strokeWidth={1.9} aria-hidden="true" />
              : <Laptop size={15} strokeWidth={1.85} aria-hidden="true" />}
            {otherHostsCount > 0 && <span className="host-switcher-corner-dot" aria-hidden="true" />}
          </>
        ) : (
          <>
            <span className={`host-switcher-dot ${isRemoteHost ? "is-remote" : "is-online"}`} aria-hidden="true" />
            <span className="host-switcher-name">{activeHostName}</span>
            {isRemoteHost && <span className="host-switcher-tag">{L("远端", "Remote")}</span>}
            {otherHostsCount > 0 && (
              <span
                className="host-switcher-badge"
                title={L(`其他设备有 ${otherHostsCount} 条待办`, `${otherHostsCount} pending on other devices`)}
              >
                {otherHostsCount > 99 ? "99+" : otherHostsCount}
              </span>
            )}
            <ChevronDown size={12.5} strokeWidth={1.9} className="host-switcher-chev" aria-hidden="true" />
          </>
        )}
      </button>

      {open && (
        <Suspense fallback={null}>
          <HostSwitcherPopover
            popRef={popRef}
            pos={pos}
            activeHostId={activeHostId}
            localHost={localHost}
            hosts={hosts}
            countByHost={countByHost}
            onSelectHost={onSelectHost}
            onManageDevices={onManageDevices}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
