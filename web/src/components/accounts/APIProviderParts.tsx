import { Check, SlidersHorizontal, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import type {
  APIProviderKeyView,
  APIProviderPreset,
  APIProviderTarget,
  APIProviderView,
  Agent,
  Locale,
} from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { quotaTime, quotaTone } from "../../lib/quotaDisplay";
import { computeQuotaPace, quotaNotStarted } from "../../lib/quotaPace";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../../ui/AgentAvatar";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import { QuotaBar } from "../../ui/QuotaBar";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

export function formatProtocolLabel(protocol: string, locale?: Locale): string {
  return protocol === "anthropic-messages"
    ? tr("Anthropic 兼容", "Anthropic-compatible", locale)
    : tr("OpenAI 兼容", "OpenAI-compatible", locale);
}

export function keyDotClass(k: APIProviderKeyView): string {
  if (k.probe?.invalid) return "is-danger";
  if (k.active) return "is-green";
  return "is-muted";
}

export function SyncHint({ targets, preset }: { targets: APIProviderTarget[]; preset: string }) {
  const { L } = useI18n();
  const [result, setResult] = useState("");
  const target = targets.find((t) => t.installed && t.unavailable);
  if (!target) return null;
  const command = preset === "opencode-go" ? target.unavailableCommand : "opencode auth login";
  return (
    <div className="acct-quota-hint" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {L(target.unavailableReason ?? "", "OpenCode 2.x cannot sync or bind per-member keys. Run the copied command in a terminal.")}
      {command && (
        <button
          type="button" className="acct-sync-chip"
          style={{ maxWidth: "100%", height: "auto", minHeight: 25, overflowWrap: "anywhere" }}
          title={command}
          onClick={async () => {
            try { await navigator.clipboard.writeText(command); setResult(L("已复制", "Copied")); }
            catch { setResult(command); }
          }}
        >
          {result || L("复制登录命令", "Copy login command")}
        </button>
      )}
    </div>
  );
}

export function APIProviderTargetChips({
  targets, selectedMap, busyTargetId, onToggle, onOpenCLITools,
}: {
  targets: APIProviderTarget[];
  selectedMap: Record<string, boolean> | undefined;
  busyTargetId?: string;
  onToggle: (target: APIProviderTarget) => void;
  onOpenCLITools: (id: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-sync-chips">
      {targets.map((t) => {
        if (!t.installed) {
          return (
            <button key={t.id} type="button" className="acct-sync-chip is-uninstalled" onClick={() => onOpenCLITools(t.id)}>
              <HarnessGlyph adapter={t.id} size={13} />{L("安装 ", "Install ")}{t.label}
            </button>
          );
        }
        const on = !t.unavailable && Boolean(selectedMap?.[t.id]);
        const busy = busyTargetId === t.id;
        return (
          <button
            key={t.id} type="button"
            disabled={t.unavailable || Boolean(busyTargetId)}
            className={`acct-sync-chip${on ? " is-on" : ""}`}
            title={
              t.configHint
                ? L(`${t.label}（${t.configHint}）${t.installed ? "" : " · 未检测到 CLI"}`, `${t.label} (${t.configHint})${t.installed ? "" : " · CLI not detected"}`)
                : t.label
            }
            onClick={() => onToggle(t)}
          >
            <HarnessGlyph adapter={t.id} size={13} />
            <span>{t.label.replace(/\s*\(DSH\)$/, "")}</span>
            {on && (
              <span className="acct-sync-chk" aria-hidden="true">
                <Check size={8} strokeWidth={3} />
              </span>
            )}
            {busy && <span className="acct-muted-val">...</span>}
          </button>
        );
      })}
    </div>
  );
}

function APIProviderKeyExpandPanel({
  aliasDraft, rotateKeyDraft, baseUrlDraft, modelsDraft, confirmRemove,
  onChangeAlias, onCommitAlias, onChangeRotateKey, onRotateKey,
  onChangeBaseUrl, onChangeModels, onCommitProviderMeta,
  onAskRemove, onCancelRemove, onDeleteKey,
}: {
  aliasDraft: string;
  rotateKeyDraft: string;
  baseUrlDraft: string;
  modelsDraft: string;
  confirmRemove: boolean;
  onChangeAlias: (v: string) => void;
  onCommitAlias: () => void;
  onChangeRotateKey: (v: string) => void;
  onRotateKey: () => void;
  onChangeBaseUrl: (v: string) => void;
  onChangeModels: (v: string) => void;
  onCommitProviderMeta: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onDeleteKey: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-card-expand">
      <div className="acct-exp-row">
        <span className="acct-exp-label">{L("密钥备注", "Key label")}</span>
        <input
          className="acct-alias-input" value={aliasDraft} placeholder={L("如：日常主 Key", "e.g., Primary key")}
          onChange={(e) => onChangeAlias(e.target.value)} onBlur={onCommitAlias}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>
      <div className="acct-exp-row">
        <span className="acct-exp-label">{L("替换 API Key", "Replace API Key")}</span>
        <div className="acct-inline-edit">
          <input
            type="password" className="acct-alias-input" value={rotateKeyDraft}
            placeholder={L("留空不修改，填入新 Key 回车保存", "Leave blank to keep current, or enter a new key")}
            onChange={(e) => onChangeRotateKey(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") onRotateKey(); }}
          />
          {rotateKeyDraft.trim() && (
            <button type="button" className="btn primary btn-sm" onClick={onRotateKey}>
              {L("保存", "Save")}
            </button>
          )}
        </div>
      </div>
      <div className="acct-exp-row">
        <span className="acct-exp-label">Base URL</span>
        <input
          className="acct-alias-input acct-mono-input" value={baseUrlDraft} placeholder="https://api.deepseek.com"
          onChange={(e) => onChangeBaseUrl(e.target.value)} onBlur={onCommitProviderMeta}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>
      <div className="acct-exp-row">
        <span className="acct-exp-label">{L("可用模型", "Models")}</span>
        <input
          className="acct-alias-input acct-mono-input" value={modelsDraft}
          placeholder={L("model-a, model-b（逗号分隔）", "model-a, model-b (comma-separated)")}
          onChange={(e) => onChangeModels(e.target.value)} onBlur={onCommitProviderMeta}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>
      <div className="acct-exp-foot">
        <span className="acct-exp-note">
          {L("仅管理猫咖写入的条目，不覆盖本机手写 OAuth", "Manages only Clowder-synced entries; never overwrites local OAuth credentials.")}
        </span>
        {confirmRemove ? (
          <div className="acct-remove-confirm">
            <span>{L("确认移除此 Key？", "Remove this key?")}</span>
            <button type="button" className="btn danger-fill btn-sm" onClick={onDeleteKey}>{L("移除", "Remove")}</button>
            <button type="button" className="btn ghost btn-sm" onClick={onCancelRemove}>{L("取消", "Cancel")}</button>
          </div>
        ) : (
          <button type="button" className="btn danger-ghost btn-sm" onClick={onAskRemove}>
            <Trash2 size={12} />
            <span>{L("移除此 Key", "Remove key")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function APIProviderKeyProbeSection({
  provider, k, remaining, isProbing, onProbeKey,
}: {
  provider: APIProviderView;
  k: APIProviderKeyView;
  remaining: boolean;
  isProbing: boolean;
  onProbeKey: () => void;
}) {
  const { L } = useI18n();
  const probeDisplay = k.probe?.balance || k.probe?.status || "";
  const hasWindows = !!k.probe?.windows?.length;

  return (
    <>
      {hasWindows && (isProbing || k.probe?.error) ? null : k.probe?.error ? (
        <div className="acct-quota-hint is-err">{k.probe.error}</div>
      ) : isProbing ? (
        <div className="acct-quota-hint">{L("正在检测连通性与余额...", "Checking connection and balance…")}</div>
      ) : probeDisplay ? (
        <div className="acct-q-head">
          <span className="acct-q-name">{k.probe?.balance ? L("账户余额", "Balance") : L("连通状态", "Status")}</span>
          <span className="acct-q-pct">{probeDisplay}</span>
        </div>
      ) : null}

      {k.probe?.windows?.map((w) => {
        const fill = remaining ? 100 - w.usedPercent : w.usedPercent;
        const tone = quotaTone(w.usedPercent);
        const pace = computeQuotaPace(w, remaining);
        const pct = (remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) + Math.round(fill * 10) / 10 + "%";
        return (
          <div key={w.name} className="acct-q-win" title={pace?.tooltip}>
            <div className="acct-q-head">
              <span className="acct-q-name">{w.name}</span>
              <span className={`acct-q-pct${quotaNotStarted(w) ? "" : ` is-${tone}`}`}>
                {quotaNotStarted(w) ? L("尚未开始", "Not started") : pct}
              </span>
            </div>
            <QuotaBar fillPct={fill} tone={tone} pace={pace} haloColor="var(--card)" />
          </div>
        );
      })}

      {hasWindows && (
        <div className="acct-quota-footer">
          {k.probe?.readAt && <span>{L("更新于 ", "Updated ")}{quotaTime(k.probe.readAt)}</span>}
          {isProbing ? L("更新中…", "Updating…") : k.probe?.error && (
            <>
              <span title={k.probe.error}>{k.probe.invalid ? k.probe.error : L("网络异常，保留旧值", "Refresh failed, showing previous values")}</span>
              <button type="button" onClick={onProbeKey}>{L("重试", "Retry")}</button>
            </>
          )}
        </div>
      )}

      {provider.models && provider.models.length > 0 && k.active && (
        <div className="acct-model-tags">
          {provider.models.slice(0, 5).map((mid) => (
            <span key={mid} className="acct-model-tag">{mid}</span>
          ))}
          {provider.models.length > 5 && (
            <span className="acct-model-tag">
              {L(`+${provider.models.length - 5} 个模型`, `+${provider.models.length - 5} more`)}
            </span>
          )}
        </div>
      )}
    </>
  );
}

export interface APIProviderKeyCardProps {
  provider: APIProviderView;
  k: APIProviderKeyView;
  boundAgents: Agent[];
  remaining: boolean;
  resolvedLocale: Locale;
  expanded: boolean;
  isProbing: boolean;
  busyActiveKeyId: string;
  aliasDraft: string;
  rotateKeyDraft: string;
  baseUrlDraft: string;
  modelsDraft: string;
  confirmRemove: boolean;
  onSetActiveKey: () => void;
  onProbeKey: () => void;
  onToggleExpand: () => void;
  onChangeAlias: (v: string) => void;
  onCommitAlias: () => void;
  onChangeRotateKey: (v: string) => void;
  onRotateKey: () => void;
  onChangeBaseUrl: (v: string) => void;
  onChangeModels: (v: string) => void;
  onCommitProviderMeta: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onDeleteKey: () => void;
  reorderGrip?: ReactNode;
}

export function APIProviderKeyCard({
  provider, k, boundAgents, remaining, resolvedLocale, expanded, isProbing, busyActiveKeyId,
  aliasDraft, rotateKeyDraft, baseUrlDraft, modelsDraft, confirmRemove,
  onSetActiveKey, onProbeKey, onToggleExpand,
  onChangeAlias, onCommitAlias, onChangeRotateKey, onRotateKey,
  onChangeBaseUrl, onChangeModels, onCommitProviderMeta,
  onAskRemove, onCancelRemove, onDeleteKey, reorderGrip,
}: APIProviderKeyCardProps) {
  const { L } = useI18n();

  return (
    <div className="acct-card">
      <div className="acct-card-main">
        <div className="acct-card-top">
          <div className="acct-card-who">
            <span className={`acct-dot ${keyDotClass(k)}`} />
            <div className="acct-card-name-wrap">
              <div className="acct-card-name-line">
                <span className="acct-card-name" title={k.alias}>{k.alias}</span>
                <span className="acct-chip is-neutral">{formatProtocolLabel(provider.protocol, resolvedLocale)}</span>
                {k.active && <span className="acct-chip is-blue">{L("默认", "Default")}</span>}
                {k.probe?.invalid && <span className="acct-chip is-danger">{L("无效", "Invalid")}</span>}
              </div>
              <div className="acct-card-email acct-mono-sub">{k.maskedKey}</div>
            </div>
          </div>

          <div className="acct-card-actions">
            {boundAgents.length > 0 && (
              <span
                className="acct-bound-group"
                title={L(
                  `独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`,
                  `Pinned to members: ${boundAgents.map((a) => a.displayName || a.name).join(", ")}`,
                )}
              >
                <span className="acct-ava-stack">
                  {boundAgents.map((ag) => (
                    <span key={ag.id} className="acct-ava-item" title={L(`独立绑定：${ag.displayName || ag.name}`, `Pinned to: ${ag.displayName || ag.name}`)}>
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    </span>
                  ))}
                </span>
              </span>
            )}
            {!k.active && (
              <button type="button" className="btn primary btn-sm" disabled={busyActiveKeyId !== ""} onClick={onSetActiveKey}>
                {busyActiveKeyId === k.id ? L("切换中...", "Switching…") : L("设为默认", "Set default")}
              </button>
            )}
            <button type="button" className="icon-btn acct-card-icon-btn" title={L("测通并刷新余额", "Test connection & refresh balance")} disabled={isProbing} onClick={onProbeKey}>
              <RefreshSpinner active={isProbing} size={12} />
            </button>
            <button
              type="button" className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
              title={L("编辑备注、密钥、端点与移除", "Edit label, key, endpoint, or remove")}
              aria-expanded={expanded} onClick={onToggleExpand}
            >
              <SlidersHorizontal size={13} />
            </button>
            {reorderGrip}
          </div>
        </div>

        <APIProviderKeyProbeSection
          provider={provider} k={k} remaining={remaining} isProbing={isProbing} onProbeKey={onProbeKey}
        />
      </div>

      {expanded && (
        <APIProviderKeyExpandPanel
          aliasDraft={aliasDraft} rotateKeyDraft={rotateKeyDraft} baseUrlDraft={baseUrlDraft}
          modelsDraft={modelsDraft} confirmRemove={confirmRemove}
          onChangeAlias={onChangeAlias} onCommitAlias={onCommitAlias}
          onChangeRotateKey={onChangeRotateKey} onRotateKey={onRotateKey}
          onChangeBaseUrl={onChangeBaseUrl} onChangeModels={onChangeModels}
          onCommitProviderMeta={onCommitProviderMeta}
          onAskRemove={onAskRemove} onCancelRemove={onCancelRemove} onDeleteKey={onDeleteKey}
        />
      )}
    </div>
  );
}

export interface AddAPIProviderFormFieldsProps {
  existingProvider?: APIProviderView | null;
  presets: APIProviderPreset[];
  targets: APIProviderTarget[];
  presetId: string;
  currentPreset?: APIProviderPreset;
  name: string;
  protocol: string;
  apiProtocolOptions: SelectOption<string>[];
  apiKey: string;
  keyAlias: string;
  makeActive: boolean;
  baseUrl: string;
  modelsText: string;
  selectedTargets: Record<string, boolean>;
  onSelectPreset: (p: APIProviderPreset) => void;
  onChangeName: (v: string) => void;
  onChangeProtocol: (v: string) => void;
  onChangeApiKey: (v: string) => void;
  onChangeKeyAlias: (v: string) => void;
  onToggleMakeActive: () => void;
  onChangeBaseUrl: (v: string) => void;
  onChangeModelsText: (v: string) => void;
  onToggleTarget: (id: string) => void;
  onOpenCLITools: (id: string) => void;
}

export function AddAPIProviderFormFields({
  existingProvider, presets, targets, presetId, currentPreset, name, protocol,
  apiProtocolOptions, apiKey, keyAlias, makeActive, baseUrl, modelsText, selectedTargets,
  onSelectPreset, onChangeName, onChangeProtocol, onChangeApiKey, onChangeKeyAlias,
  onToggleMakeActive, onChangeBaseUrl, onChangeModelsText, onToggleTarget, onOpenCLITools,
}: AddAPIProviderFormFieldsProps) {
  const { L } = useI18n();
  return (
    <>
      {!existingProvider && (
        <div>
          <div className="acct-field-label">{L("选择服务商或自定义兼容端点", "Choose a provider or custom endpoint")}</div>
          <div className="acct-cli-grid">
            {presets.map((p) => (
              <button key={p.id} type="button" className={`acct-cli-chip${presetId === p.id ? " is-active" : ""}`} onClick={() => onSelectPreset(p)}>
                <ProviderGlyph preset={p.id} size={13} />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!existingProvider && presetId === "custom" && (
        <div className="acct-two-col">
          <div>
            <label className="acct-field-label" htmlFor="prov-name-input">{L("服务商名称", "Provider name")}</label>
            <input id="prov-name-input" className="acct-text-input" value={name} onChange={(e) => onChangeName(e.target.value)} placeholder={L("如：自建中转站、硅基流动", "e.g., Custom gateway, SiliconFlow")} />
          </div>
          <div>
            <label className="acct-field-label" htmlFor="prov-proto-select">{L("协议类型", "Protocol")}</label>
            <SelectField id="prov-proto-select" variant="field" ariaLabel={L("协议类型", "Protocol")} value={protocol} options={apiProtocolOptions} onChange={onChangeProtocol} />
          </div>
        </div>
      )}

      <div className="acct-two-col">
        <div>
          <label className="acct-field-label" htmlFor="prov-apikey-input">API Key</label>
          <input id="prov-apikey-input" type="password" className="acct-text-input" value={apiKey} onChange={(e) => onChangeApiKey(e.target.value)} placeholder={currentPreset?.keyPlaceholder || "sk-..."} />
        </div>
        <div>
          <label className="acct-field-label" htmlFor="prov-key-alias">{L("密钥备注（可选）", "Key label (optional)")}</label>
          <input id="prov-key-alias" className="acct-text-input" value={keyAlias} onChange={(e) => onChangeKeyAlias(e.target.value)} placeholder={existingProvider ? L("如：备用 Key", "e.g., Backup key") : L("如：日常主 Key", "e.g., Primary key")} />
        </div>
      </div>

      {existingProvider && (
        <div className="acct-exp-row">
          <span className="acct-exp-label">{L("设为当前默认 Key 并立即同步", "Set as default key and sync immediately")}</span>
          <button type="button" role="switch" aria-checked={makeActive} className={`acct-toggle sm${makeActive ? " is-on" : ""}`} onClick={onToggleMakeActive} />
        </div>
      )}

      {!existingProvider && (
        <>
          <div>
            <label className="acct-field-label" htmlFor="prov-baseurl-input">
              {L("Base URL（官方默认已填，自定义中转站可改）", "Base URL (prefilled with official endpoint; customize if needed)")}
            </label>
            <input id="prov-baseurl-input" className="acct-text-input acct-mono-input" value={baseUrl} onChange={(e) => onChangeBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" />
          </div>

          {presetId === "custom" && (
            <div>
              <label className="acct-field-label" htmlFor="prov-models-input">{L("模型 ID（可选，逗号分隔）", "Model IDs (optional, comma-separated)")}</label>
              <input id="prov-models-input" className="acct-text-input acct-mono-input" value={modelsText} onChange={(e) => onChangeModelsText(e.target.value)} placeholder="deepseek-v4-pro, claude-sonnet-4-6" />
            </div>
          )}

          {targets.length > 0 && (
            <div>
              <div className="acct-field-label">{L("同步写入以下 CLI", "Sync to CLIs")}</div>
              <APIProviderTargetChips
                targets={targets} selectedMap={selectedTargets}
                onToggle={(t) => onToggleTarget(t.id)} onOpenCLITools={onOpenCLITools}
              />
              <SyncHint targets={targets} preset={presetId} />
            </div>
          )}
        </>
      )}
    </>
  );
}
