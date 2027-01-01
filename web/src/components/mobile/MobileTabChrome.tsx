import { ChevronDown, Lock, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import {
  getAndroidUpdateState,
  hasAndroidUpdateReady,
  subscribeAndroidEvents,
  supportsAndroidSelfUpdate,
  type AndroidUpdateState,
} from "../../lib/androidBridge";
import type { RelayHostState } from "../../lib/relayClient";

export function useAndroidUpdateState(): AndroidUpdateState | null {
  const [state, setState] = useState<AndroidUpdateState | null>(() =>
    supportsAndroidSelfUpdate() ? getAndroidUpdateState() : null,
  );

  useEffect(() => {
    if (!supportsAndroidSelfUpdate()) return;
    setState(getAndroidUpdateState());
    return subscribeAndroidEvents((ev) => {
      if (ev.type === "update_state") setState(ev.state);
    });
  }, []);

  return state;
}

export function MobileHostPill({
  activeHost,
  hostConnecting,
  variant = "pill",
  L,
  onOpenDevices,
}: {
  activeHost: RelayHostState | undefined;
  hostConnecting: boolean;
  variant?: "pill" | "inline";
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
}) {
  const updateState = useAndroidUpdateState();
  const hasUpdate = hasAndroidUpdateReady(updateState);
  return (
    <button
      type="button"
      className={`m-host-pill${variant === "inline" ? " is-inline" : ""}`}
      onClick={onOpenDevices}
      aria-label={
        hasUpdate
          ? L("切换电脑、管理设备或更新客户端", "Switch computer, manage devices, or update app")
          : L("切换电脑或管理设备", "Switch computer or manage devices")
      }
    >
      <span
        className={`m-dot ${
          hostConnecting ? "is-working" : activeHost?.online ? "is-on" : "is-idle"
        }`}
      />
      <span className="m-host-pill-name">
        {activeHost?.deviceName ?? L("未配对电脑", "No computer")}
      </span>
      <ChevronDown size={13} />
      {hasUpdate && <span className="m-host-pill-update-dot" aria-hidden="true" />}
    </button>
  );
}

export function MobileUnpairedEmpty({
  description,
  L,
  onOpenDevices,
}: {
  description: string;
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
}) {
  return (
    <div className="m-empty-center">
      <div className="m-empty-ico">
        <Lock size={22} />
      </div>
      <h2>{L("连接你的电脑猫咖", "Connect your computer")}</h2>
      <p>{description}</p>
      <button type="button" className="btn primary" onClick={onOpenDevices}>
        {L("立即配对电脑", "Pair computer")}
      </button>
    </div>
  );
}

export function MobileTabLoadingFallback({
  title,
  label,
}: {
  title: string;
  label: string;
}) {
  return (
    <div className="m-tab-page">
      <header className="m-page-header">
        <h1 className="m-page-title">{title}</h1>
      </header>
      <div className="m-empty-center">
        <p>{label}</p>
      </div>
    </div>
  );
}

export function MobileOfflineBanner({
  activeHost,
  hostConfirmedOffline,
  hostLoadError,
  L,
  onRetryConnection,
}: {
  activeHost: RelayHostState;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  L: (zh: string, en: string) => string;
  onRetryConnection: () => void;
}) {
  if (!hostConfirmedOffline && !hostLoadError) return null;
  return (
    <div className="m-conn-bar is-warn">
      <span className="m-dot is-needs-reply" />
      <span className="m-conn-bar-txt">
        {hostConfirmedOffline
          ? L(`${activeHost.deviceName} 当前离线`, `${activeHost.deviceName} is offline`)
          : hostLoadError}
      </span>
      <button type="button" className="m-conn-bar-btn" onClick={onRetryConnection}>
        <RefreshCw size={12} />
        <span>{L("重试", "Retry")}</span>
      </button>
    </div>
  );
}
