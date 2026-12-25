import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type APIProviderKeyView,
  type APIProviderPreset,
  type APIProviderTarget,
  type APIProviderView,
  type AccountsSnapshot,
  type Agent,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useQuotaDisplay } from "../../lib/quotaDisplay";
import { usePointerReorder } from "../../lib/usePointerReorder";
import { AccountReorderRow } from "./AccountReorderRow";
import {
  APIProviderKeyCard,
  APIProviderTargetChips,
  AddAPIProviderFormFields,
  SyncHint,
  formatProtocolLabel,
} from "./APIProviderParts";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import type { SelectOption } from "../../ui/SelectField";

interface APIProviderWorkspaceProps {
  provider: APIProviderView;
  onOpenCLITools: (id: string) => void;
  targets: APIProviderTarget[];
  agents: Agent[];
  onClearNotice: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onSnapshot: (snap: AccountsSnapshot) => void;
  busyReorder?: boolean;
  onReorderKeys?: (ids: string[]) => void;
  onOpenAddKey: (provider: APIProviderView) => void;
  onProviderDeleted: (snap: AccountsSnapshot) => void;
  onAccountsChanged?: () => void;
}

function useAPIProviderKeyActions({
  provider, aliasDraft, setAliasDraft, rotateKeyDraft, setRotateKeyDraft,
  setConfirmRemoveKeyId, setExpandedKeyId,
  onClearNotice, onNotice, onError, onSnapshot, onAccountsChanged,
}: {
  provider: APIProviderView;
  aliasDraft: string;
  setAliasDraft: (v: string) => void;
  rotateKeyDraft: string;
  setRotateKeyDraft: (v: string) => void;
  setConfirmRemoveKeyId: (v: string) => void;
  setExpandedKeyId: (v: string) => void;
  onClearNotice: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onSnapshot: (snap: AccountsSnapshot) => void;
  onAccountsChanged?: () => void;
}) {
  const { L } = useI18n();
  const [busyProbeKeyIds, setBusyProbeKeyIds] = useState<Set<string>>(() => new Set());
  const [busyActiveKeyId, setBusyActiveKeyId] = useState("");

  const handleSetActiveKey = async (k: APIProviderKeyView) => {
    if (busyActiveKeyId) return;
    setBusyActiveKeyId(k.id); onClearNotice();
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { active: true });
      onSnapshot(res.snapshot);
      onNotice(L(`「${provider.name}」已切换默认 Key 为「${k.alias}」`, `Set "${k.alias}" as the default key for "${provider.name}"`));
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyActiveKeyId(""); }
  };

  const handleProbeKey = async (k: APIProviderKeyView) => {
    if (busyProbeKeyIds.has(k.id)) return;
    setBusyProbeKeyIds((prev) => { const next = new Set(prev); next.add(k.id); return next; });
    onClearNotice();
    try {
      const res = await api.probeAPIProviderKey(provider.id, k.id);
      onSnapshot(res.snapshot);
      const updated = res.provider.keys.find((x) => x.id === k.id);
      if (updated?.probe?.error) onError(updated.probe.error);
      else {
        const summary = updated?.probe?.balance || updated?.probe?.status || L("连通正常", "Connected");
        onNotice(L(`「${k.alias}」检测完成 · ${summary}`, `"${k.alias}" verified · ${summary}`));
      }
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally {
      setBusyProbeKeyIds((prev) => {
        if (!prev.has(k.id)) return prev;
        const next = new Set(prev); next.delete(k.id); return next;
      });
    }
  };

  const handleCommitAlias = async (k: APIProviderKeyView) => {
    const next = aliasDraft.trim();
    if (!next || next === k.alias) { setAliasDraft(k.alias); return; }
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { alias: next });
      onSnapshot(res.snapshot);
      onNotice(L(`备注已更新为「${next}」`, `Label updated to "${next}"`));
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); setAliasDraft(k.alias); }
  };

  const handleRotateKey = async (k: APIProviderKeyView) => {
    const next = rotateKeyDraft.trim();
    if (!next) return;
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { apiKey: next });
      onSnapshot(res.snapshot); setRotateKeyDraft("");
      onNotice(L(`已更新「${k.alias}」的密钥并重新同步`, `Updated key for "${k.alias}" and re-synced`));
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
  };

  const handleDeleteKey = async (k: APIProviderKeyView) => {
    try {
      const res = await api.deleteAPIProviderKey(provider.id, k.id);
      onSnapshot(res.snapshot); setConfirmRemoveKeyId(""); setExpandedKeyId("");
      onNotice(L(`已移除密钥「${k.alias}」`, `Removed key "${k.alias}"`));
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); setConfirmRemoveKeyId(""); }
  };

  return { busyProbeKeyIds, busyActiveKeyId, handleSetActiveKey, handleProbeKey, handleCommitAlias, handleRotateKey, handleDeleteKey };
}

function useAPIProviderMetaActions({
  provider, baseUrlDraft, modelsDraft, setConfirmRemoveProvider,
  onClearNotice, onNotice, onError, onSnapshot, onProviderDeleted, onAccountsChanged,
}: {
  provider: APIProviderView;
  baseUrlDraft: string;
  modelsDraft: string;
  setConfirmRemoveProvider: (v: boolean) => void;
  onClearNotice: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onSnapshot: (snap: AccountsSnapshot) => void;
  onProviderDeleted: (snap: AccountsSnapshot) => void;
  onAccountsChanged?: () => void;
}) {
  const { L } = useI18n();
  const [busySyncTarget, setBusySyncTarget] = useState("");

  const handleToggleTarget = async (target: APIProviderTarget) => {
    if (busySyncTarget) return;
    setBusySyncTarget(target.id); onClearNotice();
    const nextTargets: Record<string, boolean> = { ...provider.targets };
    const nextOn = !nextTargets[target.id];
    nextTargets[target.id] = nextOn;
    try {
      const res = await api.updateAPIProvider(provider.id, { targets: nextTargets });
      onSnapshot(res.snapshot);
      onNotice(
        nextOn
          ? L(`已将「${provider.name}」同步写入 ${target.label}`, `Synced "${provider.name}" to ${target.label}`)
          : L(`已从 ${target.label} 取消同步「${provider.name}」`, `Removed "${provider.name}" sync from ${target.label}`),
      );
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setBusySyncTarget(""); }
  };

  const handleCommitProviderMeta = async () => {
    const nextURL = baseUrlDraft.trim();
    const nextModels = modelsDraft.split(",").map((s) => s.trim()).filter(Boolean);
    if (nextURL === provider.baseUrl && nextModels.join(",") === (provider.models ?? []).join(",")) return;
    try {
      const res = await api.updateAPIProvider(provider.id, { baseUrl: nextURL, models: nextModels });
      onSnapshot(res.snapshot);
      onNotice(L(`已更新「${provider.name}」端点配置并同步`, `Updated endpoint settings for "${provider.name}" and synced`));
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
  };

  const handleDeleteProvider = async () => {
    try {
      const res = await api.deleteAPIProvider(provider.id);
      setConfirmRemoveProvider(false);
      onProviderDeleted(res.snapshot);
      onNotice(L(`已移除服务商「${provider.name}」并清理同步条目`, `Removed provider "${provider.name}" and cleaned up synced entries`));
      onAccountsChanged?.();
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); setConfirmRemoveProvider(false); }
  };

  return { busySyncTarget, handleToggleTarget, handleCommitProviderMeta, handleDeleteProvider };
}

function APIProviderHeader({
  provider, targets, busySyncTarget, onOpenAddKey, onToggleTarget, onOpenCLITools,
}: {
  provider: APIProviderView;
  targets: APIProviderTarget[];
  busySyncTarget: string;
  onOpenAddKey: () => void;
  onToggleTarget: (target: APIProviderTarget) => void;
  onOpenCLITools: (id: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="acct-plat-head">
      <div className="acct-plat-top">
        <div className="acct-plat-id">
          <div className="acct-plat-icon"><ProviderGlyph preset={provider.preset} size={18} /></div>
          <div className="acct-plat-txt">
            <div className="acct-plat-title">{provider.name}</div>
            <div className="acct-plat-sub acct-mono-sub" title={provider.baseUrl}>
              {provider.baseUrl || formatProtocolLabel(provider.protocol, resolvedLocale)}
            </div>
          </div>
        </div>
        <button type="button" className="btn btn-sm" onClick={onOpenAddKey}>
          <Plus size={12} /><span>{L("添加 Key", "Add Key")}</span>
        </button>
      </div>

      <div className="acct-plat-policy">
        <div className="acct-plat-policy-left acct-sync-bar">
          <span className="acct-plat-policy-lbl" title={L("勾选后，猫咖将默认 Key 增量写入对应 CLI 原生配置，不覆盖本机 OAuth 或其他服务商", "Clowder incrementally writes the default key into each checked CLI's native config without overwriting existing OAuth or other providers.")}>
            {L("同步至 CLI", "Sync to CLIs")}
          </span>
          <APIProviderTargetChips
            targets={targets} selectedMap={provider.targets} busyTargetId={busySyncTarget}
            onToggle={onToggleTarget} onOpenCLITools={onOpenCLITools}
          />
        </div>
      </div>
    </div>
  );
}

function APIProviderRemoveFooter({
  providerName, confirmRemove, onAskRemove, onCancelRemove, onConfirmRemove,
}: {
  providerName: string;
  confirmRemove: boolean;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-prov-footer">
      {confirmRemove ? (
        <div className="acct-remove-confirm">
          <span>{L(`确认移除整个「${providerName}」并取消各 CLI 同步？`, `Remove "${providerName}" and unsync from all CLIs?`)}</span>
          <button type="button" className="btn danger-fill btn-sm" onClick={onConfirmRemove}>{L("确认移除", "Confirm remove")}</button>
          <button type="button" className="btn ghost btn-sm" onClick={onCancelRemove}>{L("取消", "Cancel")}</button>
        </div>
      ) : (
        <button type="button" className="btn danger-ghost btn-sm" onClick={onAskRemove}>
          <Trash2 size={12} /><span>{L("移除此服务商", "Remove provider")}</span>
        </button>
      )}
    </div>
  );
}

function useAPIProviderWorkspaceState(provider: APIProviderView, agents: Agent[]) {
  const [expandedKeyId, setExpandedKeyId] = useState("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [rotateKeyDraft, setRotateKeyDraft] = useState("");
  const [baseUrlDraft, setBaseUrlDraft] = useState(provider.baseUrl);
  const [modelsDraft, setModelsDraft] = useState((provider.models ?? []).join(", "));
  const [confirmRemoveKeyId, setConfirmRemoveKeyId] = useState("");
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState(false);

  const modelsCsv = (provider.models ?? []).join(", ");
  useEffect(() => { setExpandedKeyId(""); setConfirmRemoveKeyId(""); setConfirmRemoveProvider(false); }, [provider.id]);
  useEffect(() => { setBaseUrlDraft(provider.baseUrl); setModelsDraft(modelsCsv); }, [provider.id, provider.baseUrl, modelsCsv]);

  const expandedKey = useMemo(() => provider.keys.find((k) => k.id === expandedKeyId) ?? null, [provider.keys, expandedKeyId]);
  useEffect(() => {
    if (!expandedKey) { setAliasDraft(""); setRotateKeyDraft(""); return; }
    setAliasDraft(expandedKey.alias); setRotateKeyDraft(""); setConfirmRemoveKeyId("");
  }, [expandedKey?.id, expandedKey?.alias]);

  const boundAgentsByBindingId = useMemo(() => {
    const m = new Map<string, Agent[]>();
    for (const ag of agents) {
      const bid = (ag.accountId ?? "").trim();
      if (!ag.available || !bid) continue;
      const list = m.get(bid);
      if (list) list.push(ag); else m.set(bid, [ag]);
    }
    return m;
  }, [agents]);

  return {
    expandedKeyId, setExpandedKeyId, aliasDraft, setAliasDraft, rotateKeyDraft, setRotateKeyDraft,
    baseUrlDraft, setBaseUrlDraft, modelsDraft, setModelsDraft, confirmRemoveKeyId, setConfirmRemoveKeyId,
    confirmRemoveProvider, setConfirmRemoveProvider, boundAgentsByBindingId,
  };
}

export function APIProviderWorkspace({
  provider, onOpenCLITools, targets, agents,
  onClearNotice, onNotice, onError, onSnapshot, busyReorder = false, onReorderKeys, onOpenAddKey, onProviderDeleted, onAccountsChanged,
}: APIProviderWorkspaceProps) {
  const { L, resolvedLocale } = useI18n();
  const remaining = useQuotaDisplay();
  const st = useAPIProviderWorkspaceState(provider, agents);

  const keyAct = useAPIProviderKeyActions({
    provider, aliasDraft: st.aliasDraft, setAliasDraft: st.setAliasDraft,
    rotateKeyDraft: st.rotateKeyDraft, setRotateKeyDraft: st.setRotateKeyDraft,
    setConfirmRemoveKeyId: st.setConfirmRemoveKeyId, setExpandedKeyId: st.setExpandedKeyId,
    onClearNotice, onNotice, onError, onSnapshot, onAccountsChanged,
  });
  const metaAct = useAPIProviderMetaActions({
    provider, baseUrlDraft: st.baseUrlDraft, modelsDraft: st.modelsDraft,
    setConfirmRemoveProvider: st.setConfirmRemoveProvider,
    onClearNotice, onNotice, onError, onSnapshot, onProviderDeleted, onAccountsChanged,
  });

  const keyIds = useMemo(() => provider.keys.map((k) => k.id), [provider.keys]);
  const lockedPrefixCount = provider.keys[0]?.active ? 1 : 0;
  const canSort = Boolean(onReorderKeys) && provider.keys.length - lockedPrefixCount >= 2;
  const drag = usePointerReorder({
    itemIds: keyIds,
    rowSelector: "[data-key-row-id]",
    lockedPrefixCount,
    disabled: !canSort || keyAct.busyActiveKeyId !== "" || busyReorder,
    onCommit: (nextIds) => onReorderKeys?.(nextIds),
  });
  const gripTip = L("拖动排序 · Alt + ↑ / ↓ 微调 · Esc 取消", "Drag to reorder · Alt + ↑ / ↓ · Esc to cancel");

  return (
    <>
      <APIProviderHeader
        provider={provider} targets={targets} busySyncTarget={metaAct.busySyncTarget}
        onOpenAddKey={() => onOpenAddKey(provider)}
        onToggleTarget={(t) => void metaAct.handleToggleTarget(t)}
        onOpenCLITools={onOpenCLITools}
      />

      <div ref={drag.listRef} className="acct-body">
        <SyncHint targets={targets} preset={provider.preset} />

        {canSort && (
          <div className="acct-reorder-hint">
            {L(
              "拖动调整顺序。删除默认 Key 后，排在最前的 Key 会成为默认。",
              "Drag to reorder. When the default key is removed, the first remaining key becomes the default.",
            )}
          </div>
        )}

        {provider.keys.length === 0 ? (
          <div className="empty-stage">
            <div className="empty-stage-title">{L("暂无密钥", "No keys yet")}</div>
            <div className="empty-stage-desc">{L("添加一把 API Key 后即可自动同步到上方勾选的 CLI。", "Add an API key to sync it automatically to the checked CLIs above.")}</div>
            <button type="button" className="btn primary" onClick={() => onOpenAddKey(provider)}>
              <Plus size={13} /><span>{L("添加 Key", "Add Key")}</span>
            </button>
          </div>
        ) : (
          provider.keys.map((k, idx) => (
            <AccountReorderRow
              key={k.id}
              rowAttr="data-key-row-id"
              id={k.id}
              label={k.alias}
              index={idx}
              totalCount={provider.keys.length}
              locked={idx < lockedPrefixCount}
              canSort={canSort}
              busyReorder={busyReorder}
              gripTip={gripTip}
              drag={drag}
            >
              {(grip) => (
                <APIProviderKeyCard
                  provider={provider} k={k}
                  boundAgents={st.boundAgentsByBindingId.get(k.bindingId) ?? []}
                  remaining={remaining} resolvedLocale={resolvedLocale}
                  expanded={st.expandedKeyId === k.id} isProbing={keyAct.busyProbeKeyIds.has(k.id)}
                  busyActiveKeyId={keyAct.busyActiveKeyId} aliasDraft={st.aliasDraft}
                  rotateKeyDraft={st.rotateKeyDraft} baseUrlDraft={st.baseUrlDraft} modelsDraft={st.modelsDraft}
                  confirmRemove={st.confirmRemoveKeyId === k.id}
                  onSetActiveKey={() => void keyAct.handleSetActiveKey(k)}
                  onProbeKey={() => void keyAct.handleProbeKey(k)}
                  onToggleExpand={() => { st.setExpandedKeyId((prev) => (prev === k.id ? "" : k.id)); st.setConfirmRemoveKeyId(""); }}
                  onChangeAlias={st.setAliasDraft} onCommitAlias={() => void keyAct.handleCommitAlias(k)}
                  onChangeRotateKey={st.setRotateKeyDraft} onRotateKey={() => void keyAct.handleRotateKey(k)}
                  onChangeBaseUrl={st.setBaseUrlDraft} onChangeModels={st.setModelsDraft}
                  onCommitProviderMeta={() => void metaAct.handleCommitProviderMeta()}
                  onAskRemove={() => st.setConfirmRemoveKeyId(k.id)} onCancelRemove={() => st.setConfirmRemoveKeyId("")}
                  onDeleteKey={() => void keyAct.handleDeleteKey(k)}
                  reorderGrip={grip}
                />
              )}
            </AccountReorderRow>
          ))
        )}

        <APIProviderRemoveFooter
          providerName={provider.name} confirmRemove={st.confirmRemoveProvider}
          onAskRemove={() => st.setConfirmRemoveProvider(true)}
          onCancelRemove={() => st.setConfirmRemoveProvider(false)}
          onConfirmRemove={() => void metaAct.handleDeleteProvider()}
        />
      </div>
    </>
  );
}

interface AddAPIProviderFormProps {
  initialPreset?: string;
  presets: APIProviderPreset[];
  onOpenCLITools: (id: string) => void;
  targets: APIProviderTarget[];
  /** When set, adds a new key into this existing provider instead of creating a new provider. */
  existingProvider?: APIProviderView | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onError: (msg: string) => void;
  onSaved: (provider: APIProviderView, snap: AccountsSnapshot, message: string) => void;
}

export function AddAPIProviderForm({
  initialPreset, presets, onOpenCLITools, targets, existingProvider, onBusyChange, onError, onSaved,
}: AddAPIProviderFormProps) {
  const { L } = useI18n();
  const apiProtocolOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "openai-completions", label: L("OpenAI 兼容", "OpenAI-compatible") },
      { value: "anthropic-messages", label: L("Anthropic 兼容", "Anthropic-compatible") },
    ],
    [L],
  );
  const firstPreset = presets.find((p) => p.id === initialPreset) ?? presets[0];
  const [presetId, setPresetId] = useState(firstPreset?.id || "deepseek");
  const [name, setName] = useState(firstPreset?.name || "");
  const [protocol, setProtocol] = useState(firstPreset?.protocol || "openai-completions");
  const [baseUrl, setBaseUrl] = useState(firstPreset?.defaultBaseUrl || "");
  const [modelsText, setModelsText] = useState((firstPreset?.defaultModels ?? []).join(", "));
  const [apiKey, setApiKey] = useState("");
  const [keyAlias, setKeyAlias] = useState("");
  const [makeActive, setMakeActive] = useState(true);
  const [selectedTargets, setSelectedTargets] = useState<Record<string, boolean>>(() => {
    const m: Record<string, boolean> = {};
    for (const t of targets) { if (t.installed && !t.unavailable && (initialPreset !== "deepseek" || t.id === "deepseek")) m[t.id] = true; }
    return m;
  });

  const currentPreset = useMemo(() => presets.find((p) => p.id === presetId) ?? firstPreset, [presets, presetId, firstPreset]);
  const selectPreset = (p: APIProviderPreset) => {
    setPresetId(p.id); setName(p.id === "custom" ? "" : p.name);
    setProtocol(p.protocol || "openai-completions"); setBaseUrl(p.defaultBaseUrl || "");
    setModelsText((p.defaultModels ?? []).join(", ")); onError("");
  };

  const handleSubmit = async () => {
    if (!apiKey.trim()) { onError(L("请填写 API Key", "Please enter an API key")); return; }
    onBusyChange(true); onError("");
    try {
      if (existingProvider) {
        const res = await api.addAPIProviderKey(existingProvider.id, { alias: keyAlias.trim(), apiKey: apiKey.trim(), active: makeActive });
        onSaved(res.provider, res.snapshot, L(`已为「${existingProvider.name}」添加密钥`, `Added key to "${existingProvider.name}"`));
      } else {
        if (presetId === "custom" && !name.trim()) { onError(L("请填写自定义端点名称", "Please enter a provider name")); return; }
        if (presetId === "custom" && !baseUrl.trim()) { onError(L("请填写自定义端点的 Base URL", "Please enter a Base URL")); return; }
        const models = modelsText.split(",").map((s) => s.trim()).filter(Boolean);
        const res = await api.createAPIProvider({
          preset: presetId, name: name.trim(), protocol, baseUrl: baseUrl.trim(), models,
          targets: selectedTargets, keyAlias: keyAlias.trim(), apiKey: apiKey.trim(),
        });
        onSaved(res.provider, res.snapshot, L(`已添加服务商「${res.provider.name}」并同步`, `Added provider "${res.provider.name}" and synced`));
      }
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { onBusyChange(false); }
  };

  return (
    <form
      id="acct-add-provider-form" className="acct-submodal-body-inner"
      onSubmit={(e) => { e.preventDefault(); void handleSubmit(); }}
    >
      <AddAPIProviderFormFields
        existingProvider={existingProvider} presets={presets} targets={targets}
        presetId={presetId} currentPreset={currentPreset} name={name} protocol={protocol}
        apiProtocolOptions={apiProtocolOptions} apiKey={apiKey} keyAlias={keyAlias}
        makeActive={makeActive} baseUrl={baseUrl} modelsText={modelsText} selectedTargets={selectedTargets}
        onSelectPreset={selectPreset} onChangeName={setName} onChangeProtocol={setProtocol}
        onChangeApiKey={setApiKey} onChangeKeyAlias={setKeyAlias}
        onToggleMakeActive={() => setMakeActive((v) => !v)} onChangeBaseUrl={setBaseUrl}
        onChangeModelsText={setModelsText}
        onToggleTarget={(id) => setSelectedTargets((prev) => ({ ...prev, [id]: !prev[id] }))}
        onOpenCLITools={onOpenCLITools}
      />
    </form>
  );
}
