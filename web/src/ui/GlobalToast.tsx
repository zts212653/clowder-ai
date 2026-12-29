import { AlertCircle, AlertTriangle, Check, Info, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import { onExternalLinkFailure, type ExternalLinkFailure } from "../lib/openRouter";
import { getToasts, subscribeToasts, toast, type ToastItem, type ToastTone } from "../lib/toast";
import "./GlobalToast.css";

function formatExternalLinkFailure(
  failure: ExternalLinkFailure,
  L: (zh: string, en: string) => string,
): { title: string; detail: string } {
  if (failure.code === "browser_profile_in_use") {
    return {
      title: L("未能唤起默认浏览器", "Couldn't open default browser"),
      detail: L(
        "可能与浏览器权限不一致或配置被占用，可从桌面重启猫咖",
        "Browser permissions or profile lock may be blocking launch. Try restarting Clowder from the desktop.",
      ),
    };
  }
  return {
    title: L("无法打开链接", "Unable to open link"),
    detail: L("请检查系统默认浏览器设置后重试", "Check your default browser settings and try again."),
  };
}

const TONE_ICON_CLASS: Record<ToastTone, string> = {
  success: "global-toast-icon is-success",
  error: "global-toast-icon is-error",
  warning: "global-toast-icon is-warning",
  info: "global-toast-icon is-info",
};

function ToastToneIcon({ tone }: { tone: ToastTone }) {
  if (tone === "success") return <Check size={14} strokeWidth={2.3} />;
  if (tone === "error") return <AlertCircle size={14} strokeWidth={2.1} />;
  if (tone === "warning") return <AlertTriangle size={14} strokeWidth={2.1} />;
  return <Info size={14} strokeWidth={2.1} />;
}

function GlobalToastPill({ item }: { item: ToastItem }) {
  const { L } = useI18n();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || item.durationMs <= 0) return;
    const timer = window.setTimeout(() => toast.dismiss(item.id), item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.id, item.seq, item.durationMs, paused]);

  const isMultiline = Boolean(item.detail);
  const showClose = Boolean(item.detail || item.tone === "error" || item.action || item.durationMs === 0);

  return (
    <div
      className={`global-toast-pill${isMultiline ? " is-multiline" : ""}`}
      role={item.tone === "error" ? "alert" : "status"}
      aria-live={item.tone === "error" ? "assertive" : "polite"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className={TONE_ICON_CLASS[item.tone]} aria-hidden="true">
        <ToastToneIcon tone={item.tone} />
      </span>
      <div className="global-toast-copy">
        <div className="global-toast-title">
          <span>{item.title}</span>
          {item.count > 1 && <span className="global-toast-count">×{item.count}</span>}
        </div>
        {item.detail && <div className="global-toast-detail">{item.detail}</div>}
      </div>
      {item.action && (
        <button
          type="button"
          className="global-toast-action"
          onClick={() => {
            const cb = item.action!.onClick;
            toast.dismiss(item.id);
            cb();
          }}
        >
          {item.action.label}
        </button>
      )}
      {showClose && (
        <button
          type="button"
          className="global-toast-close"
          aria-label={L("关闭提示", "Dismiss notice")}
          onClick={() => toast.dismiss(item.id)}
        >
          <X size={13} strokeWidth={2.1} />
        </button>
      )}
    </div>
  );
}

export interface GlobalToastProps {
  /** True when the custom 36/38px frameless desktop titlebar is rendered at the top. */
  hasDesktopTitlebar?: boolean;
  /** Subscribe to openRouter external-link failures and surface them as top-pill toasts. */
  bridgeExternalLinks?: boolean;
}

export function GlobalToast({
  hasDesktopTitlebar = false,
  bridgeExternalLinks = true,
}: GlobalToastProps) {
  const { L } = useI18n();
  const items = useSyncExternalStore(subscribeToasts, getToasts, getToasts);
  useEffect(() => {
    if (!bridgeExternalLinks) return;
    return onExternalLinkFailure((failure) => {
      const { title, detail } = formatExternalLinkFailure(failure, L);
      toast.error(title, {
        id: "external-link-failure",
        detail,
        durationMs: 6500,
      });
    });
  }, [bridgeExternalLinks, L]);

  useEffect(() => {
    if (items.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const latest = items[items.length - 1];
        if (latest) toast.dismiss(latest.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items]);

  if (items.length === 0 || typeof document === "undefined") return null;

  return (
    <>
      <ToastLayer items={items.filter((item) => item.placement !== "below-topbar")} hasDesktopTitlebar={hasDesktopTitlebar} />
      <ToastLayer items={items.filter((item) => item.placement === "below-topbar")} belowTopbar hasDesktopTitlebar={hasDesktopTitlebar} />
    </>
  );
}

function ToastLayer({ items, belowTopbar, hasDesktopTitlebar }: {
  items: ToastItem[];
  belowTopbar?: boolean;
  hasDesktopTitlebar?: boolean;
}) {
  const { L } = useI18n();
  const layerRef = useRef<HTMLDivElement>(null);
  const latestSeq = items.at(-1)?.seq;
  // Promote toast layer into browser top-layer so it stays above native <dialog showModal()>.
  useEffect(() => {
    const el = layerRef.current;
    if (!el || items.length === 0 || typeof el.showPopover !== "function") return;
    try {
      if (el.matches(":popover-open")) el.hidePopover();
      el.showPopover();
    } catch {
      // Fallback gracefully to fixed z-index positioning when Popover API is unavailable.
    }
  }, [items.length, latestSeq]);

  if (!items.length) return null;
  return createPortal(
    <div
      ref={layerRef}
      popover="manual"
      className={`global-toast-layer${hasDesktopTitlebar ? " has-titlebar" : ""}${belowTopbar ? " is-below-topbar" : ""}`}
      role="region"
      aria-label={L("系统提示", "Notifications")}
    >
      {items.map((item) => (
        <GlobalToastPill key={item.id} item={item} />
      ))}
    </div>,
    document.body,
  );
}
