import { Check, ChevronDown, ChevronRight, Laptop, Monitor, Settings } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LOCAL_HOST_ID, type LocalHostIdentity } from "../lib/desktopHostSync";
import { useI18n } from "../lib/i18n";
import type { RelayHostState } from "../lib/relayClient";
import "./HostSwitcher.css";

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

function HostSwitcherPopover({
  popRef,
  pos,
  activeHostId,
  localHost,
  hosts,
  countByHost,
  onSelectHost,
  onManageDevices,
  onClose,
}: {
  popRef: RefObject<HTMLDivElement | null>;
  pos: { top: number; left: number };
  activeHostId: string;
  localHost: LocalHostIdentity;
  hosts: RelayHostState[];
  countByHost: Record<string, number>;
  onSelectHost: (hostId: string) => void;
  onManageDevices: () => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const localPending = countByHost[LOCAL_HOST_ID] ?? 0;

  return createPortal(
    <div ref={popRef} className="host-switcher-pop" role="menu" style={{ top: pos.top, left: pos.left }}>
      <div className="host-pop-head">
        <span>{L("我的设备 · 宿主机", "My Devices · Hosts")}</span>
        <span>{L("E2EE 同主权", "E2EE Owned")}</span>
      </div>

      <button
        type="button"
        role="menuitemradio"
        aria-checked={activeHostId === LOCAL_HOST_ID}
        className={`host-pop-row${activeHostId === LOCAL_HOST_ID ? " is-selected" : ""}`}
        onClick={() => {
          onClose();
          onSelectHost(LOCAL_HOST_ID);
        }}
      >
        <span className="host-pop-ico"><Laptop size={15} strokeWidth={1.85} /></span>
        <span className="host-pop-body">
          <span className="host-pop-name">
            <span>{localHost.deviceName}</span>
            <span className="host-switcher-dot is-online" aria-hidden="true" />
          </span>
          <span className="host-pop-sub">{L("本机", "This computer")}</span>
        </span>
        <span className="host-pop-right">
          {localPending > 0 && (
            <span className="host-switcher-badge">{localPending > 99 ? "99+" : localPending}</span>
          )}
          {activeHostId === LOCAL_HOST_ID && <Check size={14} strokeWidth={2} />}
        </span>
      </button>

      {hosts.map((h) => {
        const selected = activeHostId === h.deviceId;
        const pending = countByHost[h.deviceId] ?? 0;
        const offline = h.statusKnown && !h.online;
        const statusText = h.online
          ? h.via === "lan"
            ? h.latencyMs
              ? L(`局域网直连 · ${h.latencyMs}ms`, `LAN direct · ${h.latencyMs}ms`)
              : L("局域网直连 · E2EE", "LAN direct · E2EE")
            : L("中继在线 · E2EE", "Relay online · E2EE")
          : h.statusKnown
            ? L("离线", "Offline")
            : L("检测中…", "Checking…");
        return (
          <button
            key={h.deviceId}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            disabled={offline}
            className={`host-pop-row${selected ? " is-selected" : ""}${offline ? " is-disabled" : ""}`}
            onClick={() => {
              if (offline) return;
              onClose();
              onSelectHost(h.deviceId);
            }}
          >
            <span className="host-pop-ico"><Monitor size={15} strokeWidth={1.85} /></span>
            <span className="host-pop-body">
              <span className="host-pop-name">
                <span>{h.deviceName}</span>
                <span className={`host-switcher-dot ${h.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
              </span>
              <span className="host-pop-sub">{statusText}</span>
            </span>
            <span className="host-pop-right">
              {pending > 0 && (
                <span className="host-switcher-badge">{pending > 99 ? "99+" : pending}</span>
              )}
              {selected && <Check size={14} strokeWidth={2} />}
            </span>
          </button>
        );
      })}

      {hosts.length === 0 && (
        <div className="host-pop-empty">
          {L("尚未连接其他电脑，可在下方配对", "No other computers paired yet")}
        </div>
      )}

      <div className="host-pop-div" />

      <button
        type="button"
        role="menuitem"
        className="host-pop-row"
        onClick={() => {
          onClose();
          onManageDevices();
        }}
      >
        <span className="host-pop-ico"><Settings size={14} strokeWidth={1.85} /></span>
        <span className="host-pop-body">
          <span className="host-pop-name">{L("管理我的设备与配对…", "Manage my devices & pairing…")}</span>
          <span className="host-pop-sub">
            {L("配对手机或连接另一台猫咖", "Pair a phone or link another Clowder host")}
          </span>
        </span>
        <span className="host-pop-right"><ChevronRight size={14} /></span>
      </button>
    </div>,
    document.body,
  );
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
      )}
    </>
  );
}
