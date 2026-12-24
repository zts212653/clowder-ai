import { AlertCircle, CheckCircle2, Eye, EyeOff, Plug } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type PluginInfo,
  type PluginSettingField,
  type PluginSettingsSnapshot,
  type PluginUpdateCheckItem,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { SettingsHeader } from "../../ui/SettingsHeader";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { InstalledPluginDetail } from "./InstalledPluginsView";
import { PluginIcon } from "./PluginIcon";

export interface PluginSettingsSubpageProps {
  plugin: PluginInfo;
  upd?: PluginUpdateCheckItem;
  isBusy: boolean;
  checking: boolean;
  removing: boolean;
  onBack: () => void;
  onClose: () => void;
  onToggle: (p: PluginInfo) => void;
  onRefreshOne: (id: string) => void;
  onReinstall: (p: PluginInfo) => void;
  onRemove: (p: PluginInfo) => void;
  onSaved: (plugins: PluginInfo[], revision?: number) => void;
}

type ProbeState = { kind: "idle" } | { kind: "busy"; text: string } | { kind: "ok" | "err"; text: string };

function buildInitialDraft(fields: PluginSettingField[], snap: PluginSettingsSnapshot | null) {
  const values: Record<string, string | boolean> = {};
  for (const f of fields) {
    const cur = snap?.values?.[f.key];
    if (f.type === "boolean") {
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
  values: Record<string, string | boolean>,
  secrets: Record<string, string>,
  cleared: Set<string>,
): string[] {
  const missing: string[] = [];
  for (const f of fields) {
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

interface SettingFieldRowProps {
  field: PluginSettingField;
  value: string | boolean;
  savedMask?: string;
  cleared: boolean;
  revealed: boolean;
  invalid: boolean;
  disabled: boolean;
  onChange: (next: string | boolean) => void;
  onToggleReveal: () => void;
  onClearSecret: () => void;
}

function SettingFieldRow({
  field: f,
  value,
  savedMask,
  cleared,
  revealed,
  invalid,
  disabled,
  onChange,
  onToggleReveal,
  onClearSecret,
}: SettingFieldRowProps) {
  const { L } = useI18n();
  const hasSavedMask = Boolean(savedMask) && !cleared;
  const strVal = typeof value === "string" ? value : "";

  const selectOptions = useMemo<SelectOption[]>(
    () => (f.options ?? []).map((o) => ({ value: o.value, label: o.label || o.value })),
    [f.options],
  );

  let control;
  if (f.type === "boolean") {
    const checked = Boolean(value);
    control = (
      <button
        type="button"
        className={`plg-switch${checked ? " is-on" : ""}`}
        role="switch"
        aria-checked={checked}
        aria-label={f.label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="plg-switch-thumb" />
      </button>
    );
  } else if (f.type === "select") {
    control = (
      <SelectField
        variant="inset"
        align="right"
        ariaLabel={f.label}
        value={strVal}
        options={selectOptions}
        disabled={disabled}
        onChange={(next) => onChange(next)}
      />
    );
  } else if (f.type === "secret") {
    const placeholder = hasSavedMask
      ? L(`已保存（${savedMask}）`, `Saved (${savedMask})`)
      : f.placeholder || L("输入密钥", "Enter secret");
    control = (
      <>
        <input
          type={revealed ? "text" : "password"}
          className={`plg-sub-input${f.monospace ? " is-mono" : ""}${invalid ? " is-invalid" : ""}`}
          value={strVal}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          className="plg-sub-eye"
          disabled={disabled}
          title={revealed ? L("隐藏", "Hide") : L("显示", "Show")}
          aria-label={revealed ? L(`隐藏 ${f.label}`, `Hide ${f.label}`) : L(`显示 ${f.label}`, `Show ${f.label}`)}
          onClick={onToggleReveal}
        >
          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        {hasSavedMask && !strVal && (
          <button
            type="button"
            className="plg-sub-clear"
            disabled={disabled}
            onClick={onClearSecret}
          >
            {L("清除", "Clear")}
          </button>
        )}
      </>
    );
  } else {
    control = (
      <input
        type="text"
        className={`plg-sub-input${f.monospace ? " is-mono" : ""}${invalid ? " is-invalid" : ""}`}
        value={strVal}
        placeholder={f.placeholder || ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  const subText = f.type === "secret"
    ? (hasSavedMask && !strVal
      ? L("留空保持原值不变", "Leave blank to keep existing secret")
      : f.description || L("仅存本机受限文件（0600）", "Stored locally (0600)"))
    : f.description;

  return (
    <div className="plg-sub-row">
      <div className="plg-sub-row-l">
        <span className="plg-sub-row-k">
          <span>{f.label}</span>
          {f.required && <span className="plg-req-star" aria-hidden="true">*</span>}
        </span>
        {subText && <span className="plg-sub-row-sub">{subText}</span>}
      </div>
      <div className="plg-sub-row-r">{control}</div>
    </div>
  );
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

function usePluginSettingsForm(
  plugin: PluginInfo,
  isBusy: boolean,
  onSaved: (plugins: PluginInfo[], revision?: number) => void,
) {
  const { L } = useI18n();
  const [snap, setSnap] = useState<PluginSettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Record<string, string | boolean>>(() => buildInitialDraft(plugin.settings ?? [], null));
  const [clearedSecrets, setClearedSecrets] = useState<Set<string>>(() => new Set());
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [invalidKeys, setInvalidKeys] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<ProbeState>({ kind: "idle" });

  const fields = useMemo(() => snap?.fields ?? plugin.settings ?? [], [snap, plugin.settings]);
  const secrets = useMemo(() => snap?.secrets ?? {}, [snap]);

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
    void api
      .getPluginSettings(plugin.id)
      .then((res) => {
        if (active) applySnapshot(res);
      })
      .catch((err) => {
        if (active) {
          setProbe({
            kind: "err",
            text: err instanceof Error ? err.message : L("读取插件配置失败", "Failed to load plugin settings"),
          });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [plugin.id, applySnapshot, L]);

  const baseline = useMemo(() => buildInitialDraft(fields, snap), [fields, snap]);
  const isDirty = useMemo(
    () => clearedSecrets.size > 0 || fields.some((f) => draft[f.key] !== baseline[f.key]),
    [fields, draft, baseline, clearedSecrets],
  );
  const missingNow = useMemo(
    () => collectMissingFields(fields, draft, secrets, clearedSecrets),
    [fields, draft, secrets, clearedSecrets],
  );
  const canTest = Boolean(snap?.canTest ?? plugin.canTestSettings);
  const formBusy = loading || saving || testing || isBusy;

  const handleFieldChange = (key: string, next: string | boolean) => {
    setDraft((prev) => ({ ...prev, [key]: next }));
    setInvalidKeys((prev) => {
      if (!prev.has(key)) return prev;
      const copy = new Set(prev);
      copy.delete(key);
      return copy;
    });
    if (typeof next === "string" && next.trim() !== "") {
      setClearedSecrets((prev) => {
        if (!prev.has(key)) return prev;
        const copy = new Set(prev);
        copy.delete(key);
        return copy;
      });
    }
  };

  const handleClearSecret = (key: string) => {
    setClearedSecrets((prev) => new Set(prev).add(key));
    setDraft((prev) => ({ ...prev, [key]: "" }));
  };

  const handleToggleReveal = (key: string) => {
    setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleReset = () => {
    setDraft(baseline);
    setClearedSecrets(new Set());
    setInvalidKeys(new Set());
    setProbe({ kind: "idle" });
  };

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
      const res = await api.savePluginSettings(plugin.id, {
        values: draft,
        clearSecrets: clearedSecrets.size > 0 ? Array.from(clearedSecrets) : undefined,
      });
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
      const res = await api.testPluginSettings(plugin.id, {
        values: draft,
        clearSecrets: clearedSecrets.size > 0 ? Array.from(clearedSecrets) : undefined,
      });
      const latency = res.latencyMs > 0 ? ` · ${res.latencyMs} ms` : "";
      setProbe(
        res.ok
          ? { kind: "ok", text: `${res.message || L("连接正常", "Connection OK")}${latency}` }
          : { kind: "err", text: res.message || L("连接测试失败", "Connection test failed") },
      );
    } catch (err) {
      setProbe({ kind: "err", text: err instanceof Error ? err.message : L("连接测试失败", "Connection test failed") });
    } finally {
      setTesting(false);
    }
  };

  return {
    fields, secrets, draft, clearedSecrets, revealedKeys, invalidKeys,
    loading, saving, testing, probe, isDirty, canTest, formBusy,
    configured: snap ? snap.configured : plugin.settingsConfigured !== false,
    handleFieldChange, handleClearSecret, handleToggleReveal, handleReset, handleSave, handleTest,
  };
}

export function PluginSettingsSubpage({
  plugin,
  upd,
  isBusy,
  checking,
  removing,
  onBack,
  onClose,
  onToggle,
  onRefreshOne,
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
              className={`plg-switch${plugin.enabled ? " is-on" : ""}`}
              role="switch"
              aria-checked={plugin.enabled}
              aria-label={plugin.enabled ? L(`禁用 ${plugin.name}`, `Disable ${plugin.name}`) : L(`启用 ${plugin.name}`, `Enable ${plugin.name}`)}
              disabled={isBusy}
              onClick={() => onToggle(plugin)}
            >
              <span className="plg-switch-thumb" />
            </button>
          </div>
        }
        onClose={onClose}
      />

      <div className="plg-body">
        <div className="plg-sub-group-label">
          {form.configured
            ? L("参数配置", "Configuration")
            : L("参数配置 · 填写必填项并保存后生效", "Configuration · Complete required fields to activate")}
        </div>

        <div className="plg-sub-card">
          {form.loading ? (
            <div className="plg-sub-loading">{L("加载配置中…", "Loading configuration…")}</div>
          ) : (
            form.fields.map((f) => (
              <SettingFieldRow
                key={f.key}
                field={f}
                value={form.draft[f.key] ?? ""}
                savedMask={form.secrets[f.key]}
                cleared={form.clearedSecrets.has(f.key)}
                revealed={Boolean(form.revealedKeys[f.key])}
                invalid={form.invalidKeys.has(f.key)}
                disabled={form.saving || form.testing}
                onChange={(next) => form.handleFieldChange(f.key, next)}
                onToggleReveal={() => form.handleToggleReveal(f.key)}
                onClearSecret={() => form.handleClearSecret(f.key)}
              />
            ))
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
            flat
            onRefreshOne={onRefreshOne}
            onReinstall={onReinstall}
            onRemove={onRemove}
          />
        </div>
      </div>
    </div>
  );
}
