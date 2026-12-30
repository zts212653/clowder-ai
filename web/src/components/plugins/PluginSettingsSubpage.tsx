import { AlertCircle, CheckCircle2, Plug } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type Agent,
  type PluginInfo,
  type PluginSettingField,
  type PluginSettingListItem,
  type PluginSettingPrimitive,
  type PluginSettingsSnapshot,
  type PluginSettingValue,
  type PluginUpdateCheckItem,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { SettingsHeader } from "../../ui/SettingsHeader";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { InstalledPluginDetail } from "./InstalledPluginsView";
import { PluginIcon } from "./PluginIcon";
import {
  PluginServiceStatusCard,
  PluginSettingListSection,
  SettingFieldRow,
} from "./PluginSettingFields";

export interface PluginSettingsSubpageProps {
  plugin: PluginInfo;
  upd?: PluginUpdateCheckItem;
  isBusy: boolean;
  checking: boolean;
  removing: boolean;
  authenticatingSourceId?: string | null;
  onBack: () => void;
  onClose: () => void;
  onToggle: (p: PluginInfo) => void;
  onRefreshOne: (id: string) => void;
  onAuthenticateUpdate?: (id: string, item: PluginUpdateCheckItem) => void;
  onReinstall: (p: PluginInfo) => void;
  onRemove: (p: PluginInfo) => void;
  onSaved: (plugins: PluginInfo[], revision?: number) => void;
}

type ProbeState = { kind: "idle" } | { kind: "busy"; text: string } | { kind: "ok" | "err"; text: string };

function normalizeListValue(field: PluginSettingField, raw: unknown): PluginSettingListItem[] {
  if (!Array.isArray(raw)) return [];
  const subFields = field.itemFields ?? [];
  return raw
    .filter((el): el is Record<string, unknown> => Boolean(el) && typeof el === "object")
    .map((el, idx) => {
      const row: PluginSettingListItem = {
        _id: typeof el._id === "string" && el._id.trim() ? el._id.trim() : `item_${idx + 1}`,
      };
      for (const sub of subFields) {
        const cur = el[sub.key];
        if (sub.type === "boolean") row[sub.key] = typeof cur === "boolean" ? cur : Boolean(sub.default);
        else if (sub.type === "secret") row[sub.key] = "";
        else if (typeof cur === "string") row[sub.key] = cur;
        else if (typeof sub.default === "string") row[sub.key] = sub.default;
        else if (sub.type === "select" && sub.options?.[0]?.value) row[sub.key] = sub.options[0].value;
        else row[sub.key] = "";
      }
      return row;
    });
}

function buildInitialDraft(fields: PluginSettingField[], snap: PluginSettingsSnapshot | null) {
  const values: Record<string, PluginSettingValue> = {};
  for (const f of fields) {
    const cur = snap?.values?.[f.key];
    if (f.type === "list") {
      values[f.key] = normalizeListValue(f, cur);
    } else if (f.type === "boolean") {
      values[f.key] = typeof cur === "boolean" ? cur : Boolean(f.default);
    } else if (f.type === "secret") {
      values[f.key] = "";
    } else if (typeof cur === "string") {
      values[f.key] = cur;
    } else if (typeof f.default === "string") {
      values[f.key] = f.default;
    } else if (f.type === "select" && f.options?.[0]?.value) {
      values[f.key] = f.options[0].value;
    } else {
      values[f.key] = "";
    }
  }
  return values;
}

function collectMissingFields(
  fields: PluginSettingField[],
  values: Record<string, PluginSettingValue>,
  secrets: Record<string, string>,
  cleared: Set<string>,
): string[] {
  const missing: string[] = [];
  for (const f of fields) {
    if (f.type === "list") {
      const items = Array.isArray(values[f.key]) ? (values[f.key] as PluginSettingListItem[]) : [];
      if (f.required && items.length === 0) {
        missing.push(f.key);
        continue;
      }
      const subFields = f.itemFields ?? [];
      items.forEach((row, idx) => {
        const itemId = typeof row._id === "string" ? row._id : "";
        for (const sub of subFields) {
          if (!sub.required || sub.type === "boolean") continue;
          const raw = String(row[sub.key] ?? "").trim();
          const secPath = `${f.key}.${itemId}.${sub.key}`;
          if (sub.type === "secret") {
            const hasSaved = Boolean(secrets[secPath]) && !cleared.has(secPath);
            if (!raw && !hasSaved) missing.push(`${f.key}.${idx}.${sub.key}`);
          } else if (!raw) {
            missing.push(`${f.key}.${idx}.${sub.key}`);
          }
        }
      });
      continue;
    }
    if (!f.required || f.type === "boolean") continue;
    const raw = String(values[f.key] ?? "").trim();
    if (f.type === "secret") {
      const hasSaved = Boolean(secrets[f.key]) && !cleared.has(f.key);
      if (!raw && !hasSaved) missing.push(f.key);
    } else if (!raw) {
      missing.push(f.key);
    }
  }
  return missing;
}

function settingValuesEqual(a: PluginSettingValue | undefined, b: PluginSettingValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  }
  return false;
}

function hasAgentField(fields: PluginSettingField[]): boolean {
  return fields.some((f) => f.type === "agent" || (f.type === "list" && Boolean(f.itemFields?.some((s) => s.type === "agent"))));
}

function ProbeStatusLine({ probe }: { probe: ProbeState }) {
  if (probe.kind === "idle") return null;
  if (probe.kind === "busy") {
    return (
      <span className="plg-probe-line is-busy">
        <RefreshSpinner active size={12} />
        <span>{probe.text}</span>
      </span>
    );
  }
  return (
    <span className={`plg-probe-line is-${probe.kind}`}>
      {probe.kind === "ok" ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
      <span>{probe.text}</span>
    </span>
  );
}

function pruneListInvalidKeys(prev: Set<string>, key: string): Set<string> {
  let changed = false;
  const copy = new Set<string>();
  for (const k of prev) {
    if (k === key || k.startsWith(`${key}.`)) changed = true;
    else copy.add(k);
  }
  return changed ? copy : prev;
}

function pruneListClearedSecrets(prev: Set<string>, key: string, next: PluginSettingListItem[]): Set<string> {
  let changed = false;
  const copy = new Set(prev);
  for (const row of next) {
    const itemId = typeof row._id === "string" ? row._id : "";
    if (!itemId) continue;
    for (const [subKey, subVal] of Object.entries(row)) {
      if (subKey === "_id" || typeof subVal !== "string" || !subVal.trim()) continue;
      if (copy.delete(`${key}.${itemId}.${subKey}`)) changed = true;
    }
  }
  return changed ? copy : prev;
}

function usePluginSettingsForm(
  plugin: PluginInfo,
  isBusy: boolean,
  onSaved: (plugins: PluginInfo[], revision?: number) => void,
) {
  const { L } = useI18n();
  const [snap, setSnap] = useState<PluginSettingsSnapshot | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Record<string, PluginSettingValue>>(() => buildInitialDraft(plugin.settings ?? [], null));
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [invalidKeys, setInvalidKeys] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [probe, setProbe] = useState<ProbeState>({ kind: "idle" });

  const fields = useMemo(() => snap?.fields ?? plugin.settings ?? [], [snap, plugin.settings]);
  const secrets = useMemo(() => snap?.secrets ?? {}, [snap]);
  const needsAgents = useMemo(() => hasAgentField(fields), [fields]);

  const applySnapshot = useCallback((next: PluginSettingsSnapshot) => {
    setSnap(next);
    setDraft(buildInitialDraft(next.fields, next));
    setClearedSecrets(new Set());
    setInvalidKeys(new Set());
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setProbe({ kind: "idle" });
    void api.getPluginSettings(plugin.id)
      .then((res) => { if (active) applySnapshot(res); })
      .catch((err) => {
        if (active) setProbe({ kind: "err", text: err instanceof Error ? err.message : L("读取插件配置失败", "Failed to load plugin settings") });
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [plugin.id, applySnapshot, L]);

  useEffect(() => {
    if (!needsAgents) return;
    let active = true;
    void api.listAgents().then((list) => { if (active) setAgents(list ?? []); }).catch(() => {});
    return () => { active = false; };
  }, [needsAgents]);

  const baseline = useMemo(() => buildInitialDraft(fields, snap), [fields, snap]);
  const isDirty = useMemo(
    () => clearedSecrets.size > 0 || fields.some((f) => !settingValuesEqual(draft[f.key], baseline[f.key])),
    [fields, draft, baseline, clearedSecrets],
  );
  const missingNow = useMemo(
    () => collectMissingFields(fields, draft, secrets, clearedSecrets),
    [fields, draft, secrets, clearedSecrets],
  );
  const canTest = Boolean(snap?.canTest ?? plugin.canTestSettings);
  const formBusy = loading || saving || testing || restarting || isBusy;

  const handleFieldChange = (key: string, next: PluginSettingPrimitive) => {
    setDraft((prev) => ({ ...prev, [key]: next }));
    setInvalidKeys((prev) => (prev.has(key) ? new Set([...prev].filter((k) => k !== key)) : prev));
    if (typeof next === "string" && next.trim() !== "") {
      setClearedSecrets((prev) => (prev.has(key) ? new Set([...prev].filter((k) => k !== key)) : prev));
    }
  };

  const handleListChange = (key: string, next: PluginSettingListItem[]) => {
    setDraft((prev) => ({ ...prev, [key]: next }));
    setInvalidKeys((prev) => pruneListInvalidKeys(prev, key));
    setClearedSecrets((prev) => pruneListClearedSecrets(prev, key, next));
  };

  const handleClearSecret = (key: string) => {
    setClearedSecrets((prev) => new Set(prev).add(key));
    setDraft((prev) => ({ ...prev, [key]: "" }));
  };

  const handleClearListSecret = (listKey: string, secretPath: string, itemIdx: number, subKey: string) => {
    setClearedSecrets((prev) => new Set(prev).add(secretPath));
    setDraft((prev) => {
      const cur = Array.isArray(prev[listKey]) ? (prev[listKey] as PluginSettingListItem[]) : [];
      return { ...prev, [listKey]: cur.map((row, i) => (i === itemIdx ? { ...row, [subKey]: "" } : row)) };
    });
  };

  const handleToggleReveal = (key: string) => setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  const handleReset = () => { setDraft(baseline); setClearedSecrets(new Set()); setInvalidKeys(new Set()); setProbe({ kind: "idle" }); };

  const buildPayload = () => ({
    values: draft,
    clearSecrets: clearedSecrets.size > 0 ? Array.from(clearedSecrets) : undefined,
  });

  const handleSave = async () => {
    if (formBusy) return;
    if (missingNow.length > 0) {
      setInvalidKeys(new Set(missingNow));
      setProbe({ kind: "err", text: L("请先填写标有 * 的必填项", "Please complete all required (*) fields") });
      return;
    }
    setSaving(true);
    setProbe({ kind: "busy", text: L("正在保存并应用…", "Saving and applying…") });
    try {
      const res = await api.savePluginSettings(plugin.id, buildPayload());
      applySnapshot(res.settings);
      onSaved(res.plugins ?? [], res.revision);
      setProbe({ kind: "ok", text: L("配置已保存并应用", "Settings saved and applied") });
    } catch (err) {
      setProbe({ kind: "err", text: err instanceof Error ? err.message : L("保存配置失败", "Failed to save settings") });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (formBusy || !canTest) return;
    if (missingNow.length > 0) {
      setInvalidKeys(new Set(missingNow));
      setProbe({ kind: "err", text: L("请先填全必填项后再测试连接", "Complete required fields before testing") });
      return;
    }
    setTesting(true);
    setProbe({ kind: "busy", text: L("正在测试连接…", "Testing connection…") });
    try {
      const res = await api.testPluginSettings(plugin.id, buildPayload());
      const latency = res.latencyMs > 0 ? ` · ${res.latencyMs} ms` : "";
      setProbe(res.ok
        ? { kind: "ok", text: `${res.message || L("连接正常", "Connection OK")}${latency}` }
        : { kind: "err", text: res.message || L("连接测试失败", "Connection test failed") });
    } catch (err) {
      setProbe({ kind: "err", text: err instanceof Error ? err.message : L("连接测试失败", "Connection test failed") });
    } finally {
      setTesting(false);
    }
  };

  const handleRestartService = async () => {
    if (formBusy || !plugin.hasService) return;
    setRestarting(true);
    try {
      const res = await api.restartPluginService(plugin.id);
      onSaved(res.plugins ?? [], res.revision);
      setProbe({ kind: "ok", text: L("已触发后台服务重启", "Background service restart triggered") });
    } catch (err) {
      setProbe({ kind: "err", text: err instanceof Error ? err.message : L("重启服务失败", "Failed to restart service") });
    } finally {
      setRestarting(false);
    }
  };

  return {
    fields, agents, secrets, draft, clearedSecrets, revealedKeys, invalidKeys,
    loading, saving, testing, restarting, probe, isDirty, canTest, formBusy,
    configured: snap ? snap.configured : plugin.settingsConfigured !== false,
    handleFieldChange, handleListChange, handleClearSecret, handleClearListSecret,
    handleToggleReveal, handleReset, handleSave, handleTest, handleRestartService,
  };
}

export function PluginSettingsSubpage({
  plugin,
  upd,
  isBusy,
  checking,
  removing,
  authenticatingSourceId,
  onBack,
  onClose,
  onToggle,
  onRefreshOne,
  onAuthenticateUpdate,
  onReinstall,
  onRemove,
  onSaved,
}: PluginSettingsSubpageProps) {
  const { L } = useI18n();
  const form = usePluginSettingsForm(plugin, isBusy, onSaved);

  return (
    <div className="plg-tab-wrap">
      <SettingsHeader
        back={{ label: L("插件", "Plugins"), onClick: onBack }}
        title={
          <span className="plg-sub-crumb-title">
            <span className="plg-sub-icon-wrap"><PluginIcon plugin={plugin} /></span>
            <span>{plugin.name}</span>
            <span className="plg-ver">v{plugin.version}</span>
          </span>
        }
        actions={
          <div className="plg-sub-head-toggle">
            <span className="plg-sub-head-state">
              {plugin.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}
            </span>
            <button
              type="button"
              className={`toggle-switch plg-switch${plugin.enabled ? " is-on" : ""}`}
              role="switch"
              aria-checked={plugin.enabled}
              aria-label={plugin.enabled ? L(`禁用 ${plugin.name}`, `Disable ${plugin.name}`) : L(`启用 ${plugin.name}`, `Enable ${plugin.name}`)}
              disabled={isBusy}
              onClick={() => onToggle(plugin)}
            />
          </div>
        }
        onClose={onClose}
      />

      <div className="plg-body">
        <PluginServiceStatusCard
          plugin={plugin}
          restarting={form.restarting}
          disabled={form.formBusy}
          onRestart={() => void form.handleRestartService()}
        />

        <div className="plg-sub-group-label">
          {form.configured
            ? L("参数配置", "Configuration")
            : L("参数配置 · 填写必填项并保存后生效", "Configuration · Complete required fields to activate")}
        </div>

        <div className="plg-sub-card">
          {form.loading ? (
            <div className="plg-sub-loading">{L("加载配置中…", "Loading configuration…")}</div>
          ) : (
            form.fields.map((f) =>
              f.type === "list" ? (
                <PluginSettingListSection
                  key={f.key}
                  field={f}
                  items={Array.isArray(form.draft[f.key]) ? (form.draft[f.key] as PluginSettingListItem[]) : []}
                  agents={form.agents}
                  secrets={form.secrets}
                  clearedSecrets={form.clearedSecrets}
                  revealedKeys={form.revealedKeys}
                  invalidKeys={form.invalidKeys}
                  disabled={form.saving || form.testing}
                  onChangeItems={(next) => form.handleListChange(f.key, next)}
                  onToggleReveal={form.handleToggleReveal}
                  onClearSecret={(secPath, idx, subKey) => form.handleClearListSecret(f.key, secPath, idx, subKey)}
                />
              ) : (
                <SettingFieldRow
                  key={f.key}
                  field={f}
                  value={(form.draft[f.key] as PluginSettingPrimitive) ?? ""}
                  agents={form.agents}
                  savedMask={form.secrets[f.key]}
                  cleared={form.clearedSecrets.has(f.key)}
                  revealed={Boolean(form.revealedKeys[f.key])}
                  invalid={form.invalidKeys.has(f.key)}
                  disabled={form.saving || form.testing}
                  onChange={(next) => form.handleFieldChange(f.key, next)}
                  onToggleReveal={() => form.handleToggleReveal(f.key)}
                  onClearSecret={() => form.handleClearSecret(f.key)}
                />
              ),
            )
          )}

          <div className="plg-sub-foot">
            <div className="plg-sub-foot-l">
              {form.canTest && (
                <button
                  type="button"
                  className="btn ghost btn-sm plg-test-btn"
                  disabled={form.formBusy}
                  onClick={() => void form.handleTest()}
                >
                  {form.testing ? <RefreshSpinner active size={12} /> : <Plug size={13} />}
                  <span>{form.testing ? L("测试中…", "Testing…") : L("测试连接", "Test connection")}</span>
                </button>
              )}
              <ProbeStatusLine probe={form.probe} />
            </div>
            <div className="plg-sub-foot-r">
              {form.isDirty && (
                <button type="button" className="btn ghost btn-sm" disabled={form.formBusy} onClick={form.handleReset}>
                  {L("还原", "Reset")}
                </button>
              )}
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={form.formBusy || (!form.isDirty && form.configured)}
                onClick={() => void form.handleSave()}
              >
                {form.saving ? L("保存中…", "Saving…") : L("保存并应用", "Save & apply")}
              </button>
            </div>
          </div>
        </div>

        <div className="plg-sub-group-label plg-sub-group-gap">
          {L("插件信息与管理", "Plugin details")}
        </div>
        <div className="plg-sub-card plg-sub-meta-card">
          <InstalledPluginDetail
            plugin={plugin}
            upd={upd}
            isBusy={isBusy}
            checking={checking}
            removing={removing}
            authenticatingSourceId={authenticatingSourceId}
            flat
            onRefreshOne={onRefreshOne}
            onAuthenticateUpdate={onAuthenticateUpdate}
            onReinstall={onReinstall}
            onRemove={onRemove}
          />
        </div>
      </div>
    </div>
  );
}
