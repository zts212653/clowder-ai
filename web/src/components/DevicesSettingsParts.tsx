import {
  Check,
  ChevronRight,
  Copy,
  Laptop,
  Lock,
  Pencil,
  QrCode,
  Smartphone,
  Trash2,
} from "lucide-react";
import type React from "react";
import type { Locale, RelayActivePairing, RelayStatusView } from "../lib/api";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import { RefreshSpinner } from "../ui/WorkingIndicator";

export type DevicesView = "overview" | "relay";
export type RelayMode = "official" | "custom";
export type DeviceCopyKey = "" | "url" | "cmd" | "fp";

export const FALLBACK_OFFICIAL_RELAY_URL = "https://clowder.shrc.babelgo.cn";

export function formatTimeShort(iso?: string, locale?: Locale): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(formatLocaleTag(locale), {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatRelayHost(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

export function DevicesRelayServerCard({
  status, relayMode, defaultRelayUrl, customRelayUrl, tokenInput,
  relayInputRef, saving, canSubmitSub,
  onSelectMode, onChangeCustomUrl, onChangeToken, onClearToken, onSubmit,
}: {
  status: RelayStatusView | null;
  relayMode: RelayMode;
  defaultRelayUrl: string;
  customRelayUrl: string;
  tokenInput: string;
  relayInputRef: React.RefObject<HTMLInputElement | null>;
  saving: boolean;
  canSubmitSub: boolean;
  onSelectMode: (mode: RelayMode) => void;
  onChangeCustomUrl: (v: string) => void;
  onChangeToken: (v: string) => void;
  onClearToken: () => void;
  onSubmit: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="devices-sec-head">
        <span>{L("中继服务器", "Relay Server")}</span>
        <span className="devices-sec-meta">{L("本机主动出站，无需公网 IP", "Outbound from this host — no public IP needed")}</span>
      </div>

      <div className="inset-group">
        <div className="devices-inset-row">
          <div className="devices-row-copy">
            <span className="devices-row-title">{L("中继模式", "Relay mode")}</span>
          </div>
          <div className="seg" role="radiogroup" aria-label={L("中继模式", "Relay mode")}>
            <button type="button" role="radio" aria-checked={relayMode === "official"} className={`seg-btn${relayMode === "official" ? " is-active" : ""}`} onClick={() => onSelectMode("official")}>
              {L("官方中继", "Official")}
            </button>
            <button type="button" role="radio" aria-checked={relayMode === "custom"} className={`seg-btn${relayMode === "custom" ? " is-active" : ""}`} onClick={() => onSelectMode("custom")}>
              {L("自定义", "Custom")}
            </button>
          </div>
        </div>

        <div className="inset-div" />

        {relayMode === "official" ? (
          <div className="devices-inset-row">
            <div className="devices-row-copy">
              <span className="devices-row-title">{L("官方地址", "Official host")}</span>
              <span className="devices-row-hint">{L("开箱即用，零配置", "Ready out of the box")}</span>
            </div>
            <span className="devices-readonly-val" title={defaultRelayUrl}>{formatRelayHost(defaultRelayUrl)}</span>
          </div>
        ) : (
          <>
            <div className="devices-inset-row">
              <div className="devices-row-copy">
                <span className="devices-row-title">{L("中继地址", "Relay URL")}</span>
              </div>
              <input
                ref={relayInputRef} type="url" className="devices-seamless-input is-mono"
                placeholder="https://relay.example.com" value={customRelayUrl}
                onChange={(e) => onChangeCustomUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && canSubmitSub) { e.preventDefault(); onSubmit(); } }}
              />
            </div>
            <div className="inset-div" />
            <div className="devices-inset-row">
              <div className="devices-row-copy">
                <span className="devices-row-title">{L("入网口令", "Access token")}</span>
                <span className="devices-row-hint">{status?.usingCustom && status?.hasToken ? L("已设", "Set") : L("选填", "Optional")}</span>
              </div>
              <div className="devices-ctrl-inline">
                <input
                  type="password" className="devices-seamless-input"
                  placeholder={status?.usingCustom && status?.hasToken ? L("••••••••（留空不变）", "•••••••• (leave blank to keep)") : L("与服务端 --token 一致", "Matches server --token")}
                  value={tokenInput} onChange={(e) => onChangeToken(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && canSubmitSub) { e.preventDefault(); onSubmit(); } }}
                />
                {status?.usingCustom && status?.hasToken && (
                  <button type="button" className="devices-inline-btn" disabled={saving} onClick={onClearToken}>
                    {L("清除", "Clear")}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}

export function DevicesRelayIdentityAndDeploy({
  status, relayMode, deviceName, canSubmitSub, copiedKey, deployCmd,
  onChangeDeviceName, onSubmit, onCopyText,
}: {
  status: RelayStatusView | null;
  relayMode: RelayMode;
  deviceName: string;
  canSubmitSub: boolean;
  copiedKey: DeviceCopyKey;
  deployCmd: string;
  onChangeDeviceName: (v: string) => void;
  onSubmit: () => void;
  onCopyText: (text: string, which: "url" | "cmd" | "fp") => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="devices-sec-head">
        <span>{L("本机身份", "Host Identity")}</span>
        <span className="devices-e2ee-badge">
          <Lock size={11} /><span>{L("端到端加密（中继零明文）", "End-to-end encrypted (zero-knowledge relay)")}</span>
        </span>
      </div>

      <div className="inset-group">
        <div className="devices-inset-row">
          <div className="devices-row-copy">
            <span className="devices-row-title">{L("本机显示名称", "Host display name")}</span>
            <span className="devices-row-hint">{L("手机端设备轨显示", "Shown in the mobile device switcher")}</span>
          </div>
          <input
            type="text" className="devices-seamless-input" placeholder={L("例如 Mac Mini", "e.g., Mac Mini")}
            value={deviceName} onChange={(e) => onChangeDeviceName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && canSubmitSub) { e.preventDefault(); onSubmit(); } }}
          />
        </div>
        <div className="inset-div" />
        <div className="devices-inset-row">
          <div className="devices-row-copy">
            <span className="devices-row-title">{L("公钥指纹", "Public key fingerprint")}</span>
            <span className="devices-row-hint">ECDSA P-256</span>
          </div>
          <button
            type="button" className="devices-fp-chip" disabled={!status?.fingerprint}
            title={L("点击复制完整设备公钥指纹", "Click to copy full device public key fingerprint")}
            onClick={() => onCopyText(status?.fingerprint || "", "fp")}
          >
            {copiedKey === "fp" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "fp" ? L("已复制", "Copied") : status?.fingerprint || "—"}</span>
          </button>
        </div>
      </div>

      {relayMode === "custom" && (
        <>
          <div className="devices-sec-head">
            <span>{L("自建中继部署命令", "Self-hosted Relay Command")}</span>
            <span className="devices-sec-meta">{L("Linux 单二进制 + HTTPS 反代", "Single Linux binary + HTTPS reverse proxy")}</span>
          </div>
          <div className="inset-group devices-deploy-card">
            <div className="devices-cmd-row">
              <code className="devices-cmd-code">{deployCmd}</code>
              <button type="button" className="btn btn-sm" onClick={() => onCopyText(deployCmd, "cmd")}>
                {copiedKey === "cmd" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "cmd" ? L("已复制", "Copied") : L("复制", "Copy")}</span>
              </button>
            </div>
            <div className="devices-deploy-note">
              {L("在公网服务器运行同版本二进制，再由 Nginx / Caddy 反代 HTTPS（含 WebSocket Upgrade）即可。", "Run the same binary on a public server behind Nginx or Caddy with HTTPS and WebSocket Upgrade enabled.")}
            </div>
          </div>
        </>
      )}
    </>
  );
}

export function DevicesHostCard({
  status, deviceName, loading, saving, enabled, effectiveUrl, hostRelayLabel, copiedKey,
  onChangeDeviceName, onCommitInlineName, onRestoreName, onCopyFp, onOpenRelaySubpage, onToggleEnabled,
}: {
  status: RelayStatusView | null;
  deviceName: string;
  loading: boolean;
  saving: boolean;
  enabled: boolean;
  effectiveUrl: string;
  hostRelayLabel: string;
  copiedKey: DeviceCopyKey;
  onChangeDeviceName: (v: string) => void;
  onCommitInlineName: () => void;
  onRestoreName: () => void;
  onCopyFp: () => void;
  onOpenRelaySubpage: () => void;
  onToggleEnabled: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="devices-host-card">
      <div className="devices-host-left">
        <span className="devices-host-ico"><Laptop size={17} /></span>
        <div className="devices-host-txt">
          <input
            type="text" className="devices-host-name" value={deviceName} placeholder={L("本机名称", "Host name")}
            disabled={loading} aria-label={L("本机显示名称", "Host display name")}
            title={L("点击直接修改本机在手机端显示的名称", "Click to edit how this host appears on your phone")}
            onChange={(e) => onChangeDeviceName(e.target.value)}
            onBlur={onCommitInlineName}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") e.currentTarget.blur();
              else if (e.key === "Escape" && status) { onRestoreName(); e.currentTarget.blur(); }
            }}
          />
          <div className="devices-host-sub">
            <span className="devices-host-relay" title={effectiveUrl || undefined}>{hostRelayLabel}</span>
            {status?.fingerprint && (
              <>
                <span className="devices-host-sep">·</span>
                <button type="button" className="devices-host-fp" title={L("点击复制本机 ECDSA P-256 公钥指纹", "Click to copy host ECDSA P-256 fingerprint")} onClick={onCopyFp}>
                  {copiedKey === "fp" ? L("已复制指纹", "Fingerprint copied") : L(`指纹 ${status.fingerprint}`, `Fingerprint ${status.fingerprint}`)}
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="devices-host-right">
        <button type="button" className="devices-config-btn" onClick={onOpenRelaySubpage}>
          <span>{L("中继设置", "Relay settings")}</span><ChevronRight size={14} />
        </button>
        <button
          type="button" role="switch" aria-checked={enabled} aria-label={L("启用远程互联", "Enable remote access")}
          className={`devices-switch${enabled ? " is-on" : ""}`} disabled={saving || loading} onClick={onToggleEnabled}
        >
          <span className="devices-switch-thumb" />
        </button>
      </div>
    </div>
  );
}

export function DevicesPairingCard({
  pairing, qrDataUrl, remainingSec, copiedKey, pairingBusy, onCopyUrl, onRefreshPair, onHidePair,
}: {
  pairing: RelayActivePairing;
  qrDataUrl: string;
  remainingSec: number;
  copiedKey: DeviceCopyKey;
  pairingBusy: boolean;
  onCopyUrl: () => void;
  onRefreshPair: () => void;
  onHidePair: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="devices-pair-card">
      <div className="devices-qr-box">
        {qrDataUrl && <img src={qrDataUrl} alt={L("手机配对二维码", "Phone pairing QR code")} />}
      </div>
      <div className="devices-pair-info">
        <div className="devices-pair-title">
          <span>{L("手机扫码配对", "Scan with your phone")}</span>
          <span className={`devices-pair-timer${remainingSec === 0 ? " is-expired" : ""}`}>
            {remainingSec > 0
              ? `${String(Math.floor(remainingSec / 60)).padStart(2, "0")}:${String(remainingSec % 60).padStart(2, "0")}`
              : L("已过期", "Expired")}
          </span>
        </div>
        <p className="devices-pair-desc">
          {L("配对密钥仅留在链接", "The pairing key stays inside the")} <code>#pair=</code>{" "}
          {L("锚点内，中继服务器全程不可见。", "URL fragment and is never sent to the relay.")}{" "}
          {remainingSec > 0 ? L("扫码后自动生效。", "Connects automatically once scanned.") : L("请点刷新重新生成。", "Click Refresh to generate a new code.")}
        </p>
        <div className="devices-pair-btns">
          <button type="button" className="btn btn-sm" onClick={onCopyUrl} data-pair-url={pairing.url ? "1" : undefined}>
            {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "url" ? L("已复制链接", "Link copied") : L("复制链接", "Copy link")}</span>
          </button>
          <button type="button" className="btn ghost btn-sm" disabled={pairingBusy} onClick={onRefreshPair}>
            <RefreshSpinner active={pairingBusy} size={12} /><span>{L("刷新", "Refresh")}</span>
          </button>
          <button type="button" className="btn ghost btn-sm" onClick={onHidePair}>{L("收起", "Hide")}</button>
        </div>
      </div>
    </div>
  );
}

export function DevicesPairedClientsList({
  clients, editingClientId, editingClientName, renamingClientId, revokingId, resolvedLocale,
  clientInputRefs, cancelClientRenameRef,
  onStartEdit, onChangeEditName, onCommitClientName, onCancelEdit, onRevoke,
}: {
  clients: NonNullable<RelayStatusView["clients"]>;
  editingClientId: string | null;
  editingClientName: string;
  renamingClientId: string | null;
  revokingId: string | null;
  resolvedLocale: Locale;
  clientInputRefs: React.RefObject<Record<string, HTMLInputElement | null>>;
  cancelClientRenameRef: React.RefObject<boolean>;
  onStartEdit: (clientId: string, displayName: string) => void;
  onChangeEditName: (v: string) => void;
  onCommitClientName: (clientId: string, originalName: string) => void;
  onCancelEdit: () => void;
  onRevoke: (clientId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="devices-sec-head">
        <span>{L("已配对手机", "Paired Phones")}</span>
        <span className="devices-sec-meta">{L(`${clients.length} 台`, `${clients.length}`)}</span>
      </div>
      <div className="inset-group">
        {clients.map((c, idx) => {
          const isEditing = editingClientId === c.clientId;
          const isBusy = renamingClientId === c.clientId || revokingId === c.clientId;
          const displayName = c.name || L("手机浏览器", "Mobile browser");
          return (
            <div key={c.clientId}>
              {idx > 0 && <div className="inset-div" />}
              <div className="devices-client-row">
                <div className="devices-client-left">
                  <span className="devices-client-ico"><Smartphone size={14} /></span>
                  <div className="devices-client-text">
                    <input
                      ref={(el) => { clientInputRefs.current[c.clientId] = el; }}
                      type="text" className="devices-client-name"
                      value={isEditing ? editingClientName : displayName}
                      placeholder={L("手机名称", "Phone name")} maxLength={60} disabled={isBusy}
                      aria-label={L(`设备 ${displayName} 的名称`, `Name for ${displayName}`)}
                      title={L("点击直接修改设备名称", "Click to rename device")}
                      onFocus={() => onStartEdit(c.clientId, displayName)}
                      onChange={(e) => onChangeEditName(e.target.value)}
                      onBlur={() => onCommitClientName(c.clientId, c.name || "")}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter") e.currentTarget.blur();
                        else if (e.key === "Escape") {
                          cancelClientRenameRef.current = true;
                          onCancelEdit();
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <span className="devices-client-meta">
                      {c.clientId.toUpperCase()}
                      {c.lastSeenAt ? L(` · 最近连接 ${formatTimeShort(c.lastSeenAt, resolvedLocale)}`, ` · Last seen ${formatTimeShort(c.lastSeenAt, resolvedLocale)}`) : ""}
                    </span>
                  </div>
                </div>
                <div className="devices-client-actions">
                  <button
                    type="button" className="icon-btn devices-rename-btn"
                    title={L("重命名设备", "Rename device")} aria-label={L(`重命名 ${displayName}`, `Rename ${displayName}`)}
                    disabled={isBusy}
                    onClick={() => {
                      const input = clientInputRefs.current[c.clientId];
                      if (input) { input.focus(); input.select(); }
                    }}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button" className="icon-btn devices-revoke-btn"
                    title={L("吊销此设备权限", "Revoke device access")} aria-label={L(`吊销 ${displayName} 权限`, `Revoke access for ${displayName}`)}
                    disabled={isBusy} onClick={() => onRevoke(c.clientId)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function DevicesEmptyStage({ pairingBusy, onStartPair }: { pairingBusy: boolean; onStartPair: () => void }) {
  const { L } = useI18n();
  return (
    <div className="devices-empty-stage">
      <span className="devices-empty-ico"><Smartphone size={18} /></span>
      <div className="devices-empty-title">{L("用手机远程接管本机猫咖", "Control Clowder remotely from your phone")}</div>
      <div className="devices-empty-desc">
        {L("点击下方生成一次性配对二维码，手机扫码即可经官方中继端到端加密直连这台电脑，无需额外配置。", "Generate a one-time pairing QR code below to connect your phone directly over an end-to-end encrypted relay with zero setup.")}
      </div>
      <div className="devices-empty-actions">
        <button type="button" className="btn primary" disabled={pairingBusy} onClick={onStartPair}>
          <QrCode size={14} /><span>{pairingBusy ? L("生成中…", "Generating…") : L("生成配对二维码", "Generate pairing QR")}</span>
        </button>
      </div>
    </div>
  );
}
