import { Check, ChevronRight, Lock, QrCode } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, subscribeGlobalEvents, type RelayActivePairing, type RelayStatusView } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { toast } from "../lib/toast";
import {
  DevicesConnectedHostsSection,
  DevicesEmptyStage,
  DevicesHostCard,
  DevicesPairedClientsList,
  DevicesPairingCard,
  DevicesRelayIdentityAndDeploy,
  DevicesRelayServerCard,
  FALLBACK_OFFICIAL_RELAY_URL,
  formatRelayHost,
  type DeviceCopyKey,
  type DevicesView,
  type RelayMode,
} from "./DevicesSettingsParts";
import { SettingsHeader } from "../ui/SettingsHeader";
import "./DevicesSettingsTab.css";

interface DevicesSettingsTabProps {
  onClose: () => void;
}

function useDevicesRelayDerived(
  status: RelayStatusView | null,
  relayMode: RelayMode,
  customRelayUrl: string,
  deviceName: string,
  tokenInput: string,
  pairing: RelayActivePairing | null,
  nowMs: number,
) {
  const remainingSec = useMemo(() => {
    if (!pairing) return 0;
    const exp = Date.parse(pairing.expiresAt);
    return Number.isNaN(exp) ? 0 : Math.max(0, Math.floor((exp - nowMs) / 1000));
  }, [pairing, nowMs]);

  const qrDataUrl = useMemo(
    () => (pairing?.qrSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}` : ""),
    [pairing],
  );

  const hasRelayChanges = useMemo(() => {
    if (!status) return false;
    const persistedMode: RelayMode = status.usingCustom ? "custom" : "official";
    if (relayMode !== persistedMode) return true;
    if (deviceName.trim() !== (status.deviceName || "").trim()) return true;
    if (relayMode === "custom") {
      if (customRelayUrl.trim() !== (status.customRelayUrl || "").trim()) return true;
      if (tokenInput.trim() !== "") return true;
    }
    return false;
  }, [status, relayMode, customRelayUrl, deviceName, tokenInput]);

  return { remainingSec, qrDataUrl, hasRelayChanges };
}

function useDevicesRelayState() {
  const { L } = useI18n();
  const [status, setStatus] = useState<RelayStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [savedFlash, setSavedFlash] = useState(false);
  const [view, setView] = useState<DevicesView>("overview");
  const [relayMode, setRelayMode] = useState<RelayMode>("official");
  const [customRelayUrl, setCustomRelayUrl] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [pairing, setPairing] = useState<RelayActivePairing | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const relayInputRef = useRef<HTMLInputElement>(null);
  const savedTimerRef = useRef<number | null>(null);

  const reportError = useCallback((msg: string) => {
    if (msg) toast.error(msg);
  }, []);
  const reportNotice = useCallback((msg: string) => {
    if (msg) toast.success(msg);
  }, []);

  const applyStatus = useCallback((st: RelayStatusView, syncInputs: boolean) => {
    setStatus(st);
    if (!st.enabled) setPairing(null);
    if (syncInputs) {
      setRelayMode(st.usingCustom ? "custom" : "official");
      setCustomRelayUrl(st.customRelayUrl || "");
      setDeviceName(st.deviceName || "");
      setEnabled(Boolean(st.enabled));
    }
  }, []);

  const load = useCallback(async (syncInputs: boolean) => {
    try {
      const st = await api.getRelayStatus();
      applyStatus(st, syncInputs);
    } catch (e) { reportError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [applyStatus, reportError]);

  useEffect(() => {
    void load(true);
    return subscribeGlobalEvents({
      onRelayStatusUpdated: (st) => { applyStatus(st, false); setEnabled(Boolean(st.enabled)); },
      onRelayClientPaired: (client) => {
        setPairing(null);
        reportNotice(L(`已配对新设备：${client.name || "手机浏览器"}`, `Paired new device: ${client.name || "Mobile browser"}`));
        void load(false);
      },
    });
  }, [L, applyStatus, load, reportNotice]);

  useEffect(() => () => { if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current); }, []);
  useEffect(() => {
    if (!pairing) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pairing]);
  useEffect(() => {
    if (view === "relay" && relayMode === "custom" && !customRelayUrl.trim()) {
      const id = window.requestAnimationFrame(() => relayInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [view, relayMode, customRelayUrl]);

  const { remainingSec, qrDataUrl, hasRelayChanges } = useDevicesRelayDerived(
    status, relayMode, customRelayUrl, deviceName, tokenInput, pairing, nowMs,
  );

  const triggerSavedFlash = useCallback(() => {
    setSavedFlash(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => { setSavedFlash(false); savedTimerRef.current = null; }, 1800);
  }, []);

  return {
    status, setStatus, loading, setError: reportError, setNotice: reportNotice, savedFlash,
    view, setView, relayMode, setRelayMode, customRelayUrl, setCustomRelayUrl,
    tokenInput, setTokenInput, deviceName, setDeviceName, enabled, setEnabled,
    pairing, setPairing, setNowMs, relayInputRef, applyStatus, remainingSec, qrDataUrl,
    hasRelayChanges, triggerSavedFlash,
  };
}

function useDevicesClientActions(s: ReturnType<typeof useDevicesRelayState>) {
  const { L } = useI18n();
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [editingClientName, setEditingClientName] = useState("");
  const [renamingClientId, setRenamingClientId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<DeviceCopyKey>("");
  const clientInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const cancelClientRenameRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);

  const handleCommitClientName = async (clientId: string, originalName: string) => {
    if (cancelClientRenameRef.current) { cancelClientRenameRef.current = false; setEditingClientId(null); setEditingClientName(""); return; }
    const trimmed = editingClientName.trim();
    setEditingClientId(null); setEditingClientName("");
    if (!trimmed || trimmed === (originalName || "").trim() || renamingClientId === clientId) return;
    setRenamingClientId(clientId); s.setError("");
    try { const st = await api.renameRelayClient(clientId, trimmed); s.setStatus(st); s.triggerSavedFlash(); }
    catch (e) { s.setError(e instanceof Error ? e.message : String(e)); }
    finally { setRenamingClientId(null); }
  };

  const handleRevoke = async (clientId: string) => {
    setRevokingId(clientId); s.setError("");
    try { const st = await api.revokeRelayClient(clientId); s.setStatus(st); s.setNotice(L("已吊销该设备的访问权限", "Revoked device access")); }
    catch (e) { s.setError(e instanceof Error ? e.message : String(e)); }
    finally { setRevokingId(null); }
  };

  const handleCopyText = async (text: string, which: "url" | "cmd" | "fp") => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(which);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => { setCopiedKey(""); copyTimerRef.current = null; }, 1600);
    } catch { /* ignore */ }
  };

  return {
    revokingId, editingClientId, setEditingClientId, editingClientName, setEditingClientName,
    renamingClientId, copiedKey, clientInputRefs, cancelClientRenameRef,
    handleCommitClientName, handleRevoke, handleCopyText,
  };
}

function useDevicesRelayActions(s: ReturnType<typeof useDevicesRelayState>) {
  const { L } = useI18n();
  const [saving, setSaving] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const clientAct = useDevicesClientActions(s);

  const syncRelayInputs = () => {
    if (!s.status) return;
    s.setRelayMode(s.status.usingCustom ? "custom" : "official");
    s.setCustomRelayUrl(s.status.customRelayUrl || "");
    s.setDeviceName(s.status.deviceName || "");
    s.setTokenInput("");
  };

  const saveSubpageConfig = async (opts?: { clearToken?: boolean }): Promise<boolean> => {
    if (s.relayMode === "custom" && !s.customRelayUrl.trim()) {
      s.setError(L("请填写自定义中继服务器地址", "Please enter a custom relay server URL"));
      return false;
    }
    setSaving(true); s.setError(""); s.setNotice("");
    try {
      const patch = s.relayMode === "official"
        ? { relayUrl: "", clearToken: s.status?.usingCustom ? true : undefined, deviceName: s.deviceName.trim() }
        : { relayUrl: s.customRelayUrl.trim(), deviceName: s.deviceName.trim(), token: opts?.clearToken ? undefined : s.tokenInput.trim() || undefined, clearToken: opts?.clearToken };
      const st = await api.updateRelayConfig(patch);
      if (st.relayUrl !== s.status?.relayUrl || st.usingCustom !== s.status?.usingCustom) s.setPairing(null);
      s.applyStatus(st, true); s.setTokenInput(""); s.triggerSavedFlash();
      return true;
    } catch (e) { s.setError(e instanceof Error ? e.message : String(e)); return false; }
    finally { setSaving(false); }
  };

  const handleToggleEnabled = async () => {
    const next = !s.enabled;
    s.setEnabled(next); setSaving(true); s.setError("");
    try { const st = await api.updateRelayConfig({ enabled: next }); s.applyStatus(st, true); s.triggerSavedFlash(); }
    catch (e) { s.setEnabled(!next); s.setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };

  const handleCommitInlineName = async () => {
    if (!s.status || saving) return;
    const trimmed = s.deviceName.trim();
    if (!trimmed) { s.setDeviceName(s.status.deviceName || ""); return; }
    if (trimmed === (s.status.deviceName || "").trim()) return;
    setSaving(true); s.setError("");
    try { const st = await api.updateRelayConfig({ deviceName: trimmed }); s.applyStatus(st, true); s.triggerSavedFlash(); }
    catch (e) { s.setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };

  const handleStartPair = async () => {
    setPairingBusy(true); s.setError(""); s.setNotice("");
    try {
      const trimmedName = s.deviceName.trim();
      if (!s.status || !s.status.enabled || (trimmedName !== "" && trimmedName !== (s.status.deviceName || "").trim())) {
        const st = await api.updateRelayConfig({ enabled: true, deviceName: trimmedName || undefined });
        s.applyStatus(st, true);
      }
      const p = await api.createRelayPairing();
      s.setNowMs(Date.now()); s.setPairing(p);
    } catch (e) { s.setError(e instanceof Error ? e.message : String(e)); }
    finally { setPairingBusy(false); }
  };

  return {
    saving, pairingBusy, ...clientAct,
    openRelaySubpage: () => { s.setError(""); s.setNotice(""); syncRelayInputs(); s.setView("relay"); },
    handleBackToOverview: () => { s.setError(""); syncRelayInputs(); s.setView("overview"); },
    saveSubpageConfig, handleToggleEnabled, handleCommitInlineName, handleStartPair,
  };
}

function DevicesRelaySubpage({
  s, a, defaultRelayUrl, deployCmd, onClose,
}: {
  s: ReturnType<typeof useDevicesRelayState>;
  a: ReturnType<typeof useDevicesRelayActions>;
  defaultRelayUrl: string;
  deployCmd: string;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const canSubmitSub = !a.saving && !s.loading && s.hasRelayChanges && !(s.relayMode === "custom" && !s.customRelayUrl.trim());
  return (
    <>
      <SettingsHeader
        back={{ label: L("我的设备", "My Devices"), onClick: a.handleBackToOverview }}
        title={L("中继设置", "Relay Settings")} onClose={onClose}
        actions={
          <>
            {canSubmitSub && (
              <button type="button" className="btn primary btn-sm" onClick={() => void a.saveSubpageConfig()}>
                {a.saving ? L("保存中…", "Saving…") : L("保存", "Save")}
              </button>
            )}
            {!canSubmitSub && s.savedFlash && (
              <span className="devices-saved-pill"><Check size={12} /><span>{L("已保存", "Saved")}</span></span>
            )}
          </>
        }
      />
      <div className="devices-wrap">
        <div className="devices-scroll">
          <DevicesRelayServerCard
            status={s.status} relayMode={s.relayMode} defaultRelayUrl={defaultRelayUrl}
            customRelayUrl={s.customRelayUrl} tokenInput={s.tokenInput} relayInputRef={s.relayInputRef}
            saving={a.saving} canSubmitSub={canSubmitSub}
            onSelectMode={(mode) => { s.setError(""); s.setRelayMode(mode); }}
            onChangeCustomUrl={s.setCustomRelayUrl} onChangeToken={s.setTokenInput}
            onClearToken={() => void a.saveSubpageConfig({ clearToken: true })}
            onSubmit={() => void a.saveSubpageConfig()}
          />
          <DevicesRelayIdentityAndDeploy
            status={s.status} relayMode={s.relayMode} deviceName={s.deviceName}
            canSubmitSub={canSubmitSub} copiedKey={a.copiedKey} deployCmd={deployCmd}
            onChangeDeviceName={s.setDeviceName} onSubmit={() => void a.saveSubpageConfig()}
            onCopyText={(txt, which) => void a.handleCopyText(txt, which)}
          />
        </div>
      </div>
    </>
  );
}

function DevicesOverviewBody({
  s, a, clients, effectiveUrl, hostRelayLabel, onClose,
}: {
  s: ReturnType<typeof useDevicesRelayState>;
  a: ReturnType<typeof useDevicesRelayActions>;
  clients: NonNullable<RelayStatusView["clients"]>;
  effectiveUrl: string;
  hostRelayLabel: string;
  onClose: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const relaySnap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  return (
    <div className="devices-wrap">
      <div className="devices-scroll">
        {s.status?.enabled && !s.status.connected && s.status.lastError && (
          <div className="devices-alert is-warn">
            <span className="devices-alert-text">{L(`中继连接异常：${s.status.lastError}`, `Relay connection error: ${s.status.lastError}`)}</span>
            <button type="button" className="devices-alert-action" onClick={a.openRelaySubpage}>{L("中继设置", "Relay settings")}</button>
          </div>
        )}

        <DevicesHostCard
          status={s.status} deviceName={s.deviceName} loading={s.loading} saving={a.saving}
          enabled={s.enabled} effectiveUrl={effectiveUrl} hostRelayLabel={hostRelayLabel} copiedKey={a.copiedKey}
          onChangeDeviceName={s.setDeviceName} onCommitInlineName={() => void a.handleCommitInlineName()}
          onRestoreName={() => s.setDeviceName(s.status?.deviceName || "")}
          onCopyFp={() => void a.handleCopyText(s.status?.fingerprint || "", "fp")}
          onOpenRelaySubpage={a.openRelaySubpage} onToggleEnabled={() => void a.handleToggleEnabled()}
        />

        {s.pairing && (
          <DevicesPairingCard
            pairing={s.pairing} qrDataUrl={s.qrDataUrl} remainingSec={s.remainingSec}
            copiedKey={a.copiedKey} pairingBusy={a.pairingBusy}
            onCopyUrl={() => void a.handleCopyText(s.pairing!.url, "url")}
            onRefreshPair={() => void a.handleStartPair()} onHidePair={() => s.setPairing(null)}
          />
        )}

        {!relayClient.isRemoteMode() && (
          <DevicesConnectedHostsSection
            hosts={relaySnap.hosts}
            localDeviceId={s.status?.deviceId}
            localDeviceName={s.deviceName.trim() || s.status?.deviceName}
            onSwitchHost={(deviceId) => {
              onClose();
              relayClient.setActiveHost(deviceId);
            }}
          />
        )}

        {s.loading ? (
          <div className="devices-loading">{L("正在读取设备状态…", "Loading device status…")}</div>
        ) : clients.length > 0 ? (
          <DevicesPairedClientsList
            clients={clients} editingClientId={a.editingClientId} editingClientName={a.editingClientName}
            renamingClientId={a.renamingClientId} revokingId={a.revokingId} resolvedLocale={resolvedLocale}
            clientInputRefs={a.clientInputRefs} cancelClientRenameRef={a.cancelClientRenameRef}
            onStartEdit={(id, name) => { a.cancelClientRenameRef.current = false; a.setEditingClientId(id); a.setEditingClientName(name); }}
            onChangeEditName={a.setEditingClientName}
            onCommitClientName={(id, orig) => void a.handleCommitClientName(id, orig)}
            onCancelEdit={() => { a.setEditingClientId(null); a.setEditingClientName(""); }}
            onRevoke={(id) => void a.handleRevoke(id)}
          />
        ) : (
          !s.pairing && relaySnap.hosts.length === 0 && (
            <DevicesEmptyStage pairingBusy={a.pairingBusy} onStartPair={() => void a.handleStartPair()} />
          )
        )}
      </div>

      <div className="devices-foot">
        <span className="devices-e2ee-foot"><Lock size={12} /><span>{L("端到端加密 · 中继服务器零明文", "End-to-end encrypted · Zero-knowledge relay")}</span></span>
        <button type="button" className="devices-foot-link" onClick={a.openRelaySubpage}>
          <span>{L("自定义中继与指纹", "Custom relay & fingerprint")}</span><ChevronRight size={13} />
        </button>
      </div>
    </div>
  );
}

export function DevicesSettingsTab({ onClose }: DevicesSettingsTabProps) {
  const { L } = useI18n();
  const s = useDevicesRelayState();
  const a = useDevicesRelayActions(s);

  const deployCmd = L(`clowder relay --addr 127.0.0.1:8787 --token "你的入网口令"`, `clowder relay --addr 127.0.0.1:8787 --token "your-access-token"`);
  const clients = s.status?.clients ?? [];
  const defaultRelayUrl = s.status?.defaultRelayUrl || FALLBACK_OFFICIAL_RELAY_URL;
  const effectiveUrl = (s.status?.relayUrl || defaultRelayUrl).trim();
  const hostRelayLabel = s.status?.usingCustom
    ? L(`自定义 · ${formatRelayHost(effectiveUrl)}`, `Custom · ${formatRelayHost(effectiveUrl)}`)
    : L("官方中继", "Official relay");

  if (s.view === "relay") {
    return (
      <DevicesRelaySubpage
        s={s} a={a} defaultRelayUrl={defaultRelayUrl} deployCmd={deployCmd} onClose={onClose}
      />
    );
  }

  const connPill = s.status && (
    <span className={`devices-conn-pill${s.status.connected ? " is-online" : s.status.enabled ? " is-warn" : ""}`}>
      <span className="devices-conn-dot" />
      {s.status.connected ? L("已连接", "Connected") : s.status.enabled ? L("重连中", "Reconnecting") : L("未启用", "Disabled")}
    </span>
  );

  return (
    <>
      <SettingsHeader
        title={L("我的设备", "My Devices")} extra={connPill} onClose={onClose}
        actions={
          <>
            {s.savedFlash && (
              <span className="devices-saved-pill"><Check size={12} /><span>{L("已保存", "Saved")}</span></span>
            )}
            <button
              type="button" className={`btn btn-sm${s.pairing ? " subtle" : " primary"}`}
              disabled={a.pairingBusy || s.loading}
              onClick={() => { if (s.pairing) s.setPairing(null); else void a.handleStartPair(); }}
            >
              <QrCode size={13} />
              <span>{s.pairing ? L("收起二维码", "Hide QR") : a.pairingBusy ? L("生成中…", "Generating…") : L("配对新设备", "Pair device")}</span>
            </button>
          </>
        }
      />
      <DevicesOverviewBody
        s={s} a={a} clients={clients} effectiveUrl={effectiveUrl} hostRelayLabel={hostRelayLabel} onClose={onClose}
      />
    </>
  );
}
