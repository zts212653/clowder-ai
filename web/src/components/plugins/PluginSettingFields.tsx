import { Check, ChevronDown, Eye, EyeOff, Plus, RotateCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  PluginInfo,
  PluginServiceStatus,
  PluginSettingField,
  PluginSettingListItem,
  PluginSettingPrimitive,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentAvatar } from "../../ui/AgentAvatar";
import { SelectField, type SelectOption } from "../../ui/SelectField";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

export function makeDefaultListItem(itemFields: PluginSettingField[]): PluginSettingListItem {
  const row: PluginSettingListItem = {
    _id: `it_${Math.random().toString(36).slice(2, 10)}`,
  };
  for (const sub of itemFields) {
    if (sub.type === "boolean") row[sub.key] = Boolean(sub.default);
    else if (sub.type === "secret") row[sub.key] = "";
    else if (typeof sub.default === "string") row[sub.key] = sub.default;
    else if (sub.type === "select" && sub.options?.[0]?.value) row[sub.key] = sub.options[0].value;
    else row[sub.key] = "";
  }
  return row;
}

interface PluginAgentPickerProps {
  label: string;
  value: string;
  agents: Agent[];
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (next: string) => void;
}

export function PluginAgentPicker({
  label,
  value,
  agents,
  placeholder,
  disabled,
  invalid,
  onChange,
}: PluginAgentPickerProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const selected = useMemo(() => agents.find((a) => a.id === value), [agents, value]);
  const emptyText = placeholder || L("不指定（跟随默认）", "Default (auto)");

  return (
    <div className="plg-agent-picker" ref={wrapRef}>
      <button
        type="button"
        className={`plg-agent-trigger${invalid ? " is-invalid" : ""}`}
        aria-label={label}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {selected ? (
          <>
            <AgentAvatar agent={selected} size={18} />
            <span className="plg-agent-name">{selected.displayName || selected.name}</span>
          </>
        ) : (
          <span className="plg-agent-placeholder">{value || emptyText}</span>
        )}
        <ChevronDown size={13} className="plg-agent-caret" />
      </button>
      {open && (
        <div className="plg-agent-menu" role="listbox" aria-label={label}>
          <button
            type="button"
            role="option"
            aria-selected={!value}
            className={`plg-agent-opt${!value ? " is-selected" : ""}`}
            onClick={() => {
              onChange("");
              setOpen(false);
            }}
          >
            <span className="plg-agent-opt-empty">{emptyText}</span>
            {!value && <Check size={13} className="plg-agent-check" />}
          </button>
          {agents.map((a) => {
            const isSel = a.id === value;
            return (
              <button
                key={a.id}
                type="button"
                role="option"
                aria-selected={isSel}
                className={`plg-agent-opt${isSel ? " is-selected" : ""}`}
                onClick={() => {
                  onChange(a.id);
                  setOpen(false);
                }}
              >
                <AgentAvatar agent={a} size={20} />
                <span className="plg-agent-name">{a.displayName || a.name}</span>
                {isSel && <Check size={13} className="plg-agent-check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface SettingFieldRowProps {
  field: PluginSettingField;
  value: PluginSettingPrimitive;
  agents: Agent[];
  savedMask?: string;
  cleared: boolean;
  revealed: boolean;
  invalid: boolean;
  disabled: boolean;
  onChange: (next: PluginSettingPrimitive) => void;
  onToggleReveal: () => void;
  onClearSecret: () => void;
}

export function SettingFieldRow({
  field: f,
  value,
  agents,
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
        className={`toggle-switch plg-switch${checked ? " is-on" : ""}`}
        role="switch"
        aria-checked={checked}
        aria-label={f.label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      />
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
  } else if (f.type === "agent") {
    control = (
      <PluginAgentPicker
        label={f.label}
        value={strVal}
        agents={agents}
        placeholder={f.placeholder}
        disabled={disabled}
        invalid={invalid}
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
          className="icon-btn plg-sub-eye"
          disabled={disabled}
          title={revealed ? L("隐藏", "Hide") : L("显示", "Show")}
          aria-label={revealed ? L(`隐藏 ${f.label}`, `Hide ${f.label}`) : L(`显示 ${f.label}`, `Show ${f.label}`)}
          onClick={onToggleReveal}
        >
          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        {hasSavedMask && !strVal && (
          <button type="button" className="plg-sub-clear" disabled={disabled} onClick={onClearSecret}>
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

interface PluginSettingListSectionProps {
  field: PluginSettingField;
  items: PluginSettingListItem[];
  agents: Agent[];
  secrets: Record<string, string>;
  clearedSecrets: Set<string>;
  revealedKeys: Record<string, boolean>;
  invalidKeys: Set<string>;
  disabled: boolean;
  onChangeItems: (next: PluginSettingListItem[]) => void;
  onToggleReveal: (secretPath: string) => void;
  onClearSecret: (secretPath: string, itemIdx: number, subKey: string) => void;
}

export function PluginSettingListSection({
  field,
  items,
  agents,
  secrets,
  clearedSecrets,
  revealedKeys,
  invalidKeys,
  disabled,
  onChangeItems,
  onToggleReveal,
  onClearSecret,
}: PluginSettingListSectionProps) {
  const { L } = useI18n();
  const subFields = field.itemFields ?? [];
  const itemLabel = field.itemLabel || field.label;

  const updateItemField = (idx: number, subKey: string, val: PluginSettingPrimitive) => {
    const next = items.map((row, i) => (i === idx ? { ...row, [subKey]: val } : row));
    onChangeItems(next);
  };

  const handleAdd = () => {
    onChangeItems([...items, makeDefaultListItem(subFields)]);
  };

  const handleRemove = (idx: number) => {
    onChangeItems(items.filter((_, i) => i !== idx));
  };

  return (
    <div className="plg-list-field">
      <div className="plg-list-field-head">
        <div className="plg-sub-row-l">
          <span className="plg-sub-row-k">
            <span>{field.label}</span>
            {field.required && <span className="plg-req-star" aria-hidden="true">*</span>}
          </span>
          {field.description && <span className="plg-sub-row-sub">{field.description}</span>}
        </div>
        <button
          type="button"
          className="btn ghost btn-sm plg-list-add-btn"
          disabled={disabled}
          onClick={handleAdd}
        >
          <Plus size={13} />
          <span>{L(`添加${itemLabel}`, `Add ${itemLabel}`)}</span>
        </button>
      </div>

      {items.length === 0 ? (
        <div className={`plg-list-empty${invalidKeys.has(field.key) ? " is-invalid" : ""}`}>
          {L(`尚未添加${itemLabel}，点击右上角添加。`, `No ${itemLabel} yet. Click Add above.`)}
        </div>
      ) : (
        <div className="plg-list-items">
          {items.map((row, idx) => {
            const itemId = typeof row._id === "string" && row._id ? row._id : `item_${idx + 1}`;
            const displayTitle = (typeof row.name === "string" && row.name.trim()) || `${itemLabel} #${idx + 1}`;
            return (
              <div key={itemId} className="plg-list-item-card">
                <div className="plg-list-item-head">
                  <span className="plg-list-item-title">{displayTitle}</span>
                  <button
                    type="button"
                    className="icon-btn plg-list-del-btn"
                    disabled={disabled}
                    title={L("删除", "Remove")}
                    aria-label={L(`删除 ${displayTitle}`, `Remove ${displayTitle}`)}
                    onClick={() => handleRemove(idx)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                <div className="plg-list-item-body">
                  {subFields.map((sub) => {
                    const secPath = `${field.key}.${itemId}.${sub.key}`;
                    const invalidKey = `${field.key}.${idx}.${sub.key}`;
                    return (
                      <SettingFieldRow
                        key={sub.key}
                        field={sub}
                        value={row[sub.key] ?? (sub.type === "boolean" ? false : "")}
                        agents={agents}
                        savedMask={secrets[secPath]}
                        cleared={clearedSecrets.has(secPath)}
                        revealed={Boolean(revealedKeys[secPath])}
                        invalid={invalidKeys.has(invalidKey)}
                        disabled={disabled}
                        onChange={(next) => updateItemField(idx, sub.key, next)}
                        onToggleReveal={() => onToggleReveal(secPath)}
                        onClearSecret={() => onClearSecret(secPath, idx, sub.key)}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function serviceStateLabel(state: PluginServiceStatus["state"], L: (zh: string, en: string) => string): string {
  switch (state) {
    case "running":
      return L("运行中", "Running");
    case "starting":
      return L("启动中", "Starting");
    case "backoff":
      return L("重连中", "Retrying");
    case "error":
      return L("异常", "Error");
    default:
      return L("未运行", "Stopped");
  }
}

export function PluginServiceStatusCard({
  plugin,
  restarting,
  disabled,
  onRestart,
}: {
  plugin: PluginInfo;
  restarting: boolean;
  disabled: boolean;
  onRestart: () => void;
}) {
  const { L } = useI18n();
  if (!plugin.hasService) return null;
  const st = plugin.service ?? { state: "stopped" };
  const dotClass = st.state === "running"
    ? "plg-svc-dot is-running"
    : st.state === "error"
      ? "plg-svc-dot is-error"
      : st.state === "starting" || st.state === "backoff"
        ? "plg-svc-dot is-warn"
        : "plg-svc-dot";
  const detail = st.message || st.lastError || (st.state === "running" && st.pid ? `PID ${st.pid}` : "");

  return (
    <div className="plg-svc-bar">
      <div className="plg-svc-bar-l">
        <span className={dotClass} aria-hidden="true" />
        <span className="plg-svc-state">{serviceStateLabel(st.state, L)}</span>
        {detail && <span className="plg-svc-msg">{detail}</span>}
      </div>
      {plugin.enabled && (
        <button
          type="button"
          className="btn ghost btn-sm"
          disabled={disabled || restarting}
          onClick={onRestart}
        >
          {restarting ? <RefreshSpinner active size={12} /> : <RotateCw size={12} />}
          <span>{restarting ? L("重启中…", "Restarting…") : L("重启服务", "Restart service")}</span>
        </button>
      )}
    </div>
  );
}
