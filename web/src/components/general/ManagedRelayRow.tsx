import { useEffect, useState } from "react";
import { api, subscribeGlobalEvents, type RelayStatusView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { getCached, subscribeCached, VIEW_CACHE_KEYS, type HostRelayPolicyCache } from "../../lib/viewCache";
import { formatManagedRelayHint, shouldShowManagedRelayRow } from "./managedRelay";

export function ManagedRelayRow() {
  const { L } = useI18n();
  const [remoteDisabled, setRemoteDisabled] = useState(
    () => Boolean(getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy)?.remoteDevicesDisabled),
  );
  const [status, setStatus] = useState<RelayStatusView | null>(null);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => subscribeCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, (next) => {
    setRemoteDisabled(Boolean(next.remoteDevicesDisabled));
  }), []);

  useEffect(() => {
    if (!remoteDisabled) { setStatus(null); return; }
    let active = true;
    void api.getRelayStatus().then((st) => { if (active) setStatus(st); }, () => {});
    const unsub = subscribeGlobalEvents({ onRelayStatusUpdated: (st) => { if (active) setStatus(st); } });
    return () => { active = false; unsub(); };
  }, [remoteDisabled]);

  if (!remoteDisabled || !shouldShowManagedRelayRow(status) || !status) return null;

  const handleReset = async () => {
    if (resetting) return;
    setResetting(true);
    setError("");
    try {
      setStatus(await api.updateRelayConfig({ relayUrl: "", clearToken: true }));
      toast.success(L("已恢复默认中继", "Reset to default relay"));
    } catch (e) {
      setError(e instanceof Error ? e.message : L("恢复失败，请重试", "Failed to reset. Please try again."));
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <div className="general-inset-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("中继服务器", "Relay server")}</span>
            <span className="general-row-hint" aria-live="polite">{formatManagedRelayHint(status, error, L)}</span>
          </div>
        </div>
        <div className="general-row-ctrl">
          <button
            type="button"
            className={status.usingCustom ? "btn btn-sm primary" : "btn btn-sm"}
            disabled={resetting}
            onClick={() => void handleReset()}
          >
            {resetting ? L("恢复中…", "Resetting…") : L("恢复默认中继", "Reset to default")}
          </button>
        </div>
      </div>
      <div className="inset-div" />
    </>
  );
}
