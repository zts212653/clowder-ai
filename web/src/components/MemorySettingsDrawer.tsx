import { WorkingIndicator } from "../ui/WorkingIndicator";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import { AlertTriangle, Plus, X } from "lucide-react";
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { api, type Agent, type MemoryConfig, type MemoryStatus } from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { NumberField } from "../ui/NumberField";
import {
  agentName, errorText, findMemoryAgent, isMemoryConfigDirty,
  memoryAutomationLabel, parsePositiveMinutes, readyMemoryAgents, toMemoryConfigDraft,
} from "../lib/memoryViewUtils";
import "./MemorySettingsDrawer.css";
interface Props {
  open: boolean; status: MemoryStatus | null; statusLoading: boolean; statusErr: string | null;
  agents: Agent[];
  onClose: () => void; onStatusChange: (status: MemoryStatus) => void;
  onRetryStatus: () => void; onOpenMembersSettings: () => void;
}
function Switch(props: { checked: boolean; label: string; disabled: boolean; onToggle: () => void }) {
  return <button type="button" role="switch" aria-checked={props.checked} aria-label={props.label}
    className={`toggle-switch${props.checked ? " is-on" : ""}`} disabled={props.disabled}
    onClick={props.onToggle} />;
}

function MemoryAutomationSection({
  draft, readyAgents, selectedAgent, automationReady, saving, configErr, saved, isDirty,
  onSelectAgent, onPatch, onSave, onOpenMembers,
}: {
  draft: ReturnType<typeof toMemoryConfigDraft>;
  readyAgents: Agent[];
  selectedAgent: Agent | undefined;
  automationReady: boolean;
  saving: boolean;
  configErr: string | null;
  saved: boolean;
  isDirty: boolean;
  onSelectAgent: (id: string) => void;
  onPatch: (values: Partial<ReturnType<typeof toMemoryConfigDraft>>) => void;
  onSave: () => void;
  onOpenMembers: () => void;
}) {
  const { L } = useI18n();
  return (
    <section className="mem-sec" aria-label={L("自动提炼设置", "Automation settings")}>
      <div className="mem-note">{L("「伙伴」的固定主题记忆默认注入上下文。长尾记忆平时不占上下文，可通过 MCP 或 CLI 按需检索。", "Companion’s fixed living memory topics are included in context by default. Long-tail memories use context only when retrieved via MCP or CLI.")}</div>
      <div className="mem-sec-head">
        <span>{L("自动提炼", "Automation")}</span>
        <span>{memoryAutomationLabel({ enabled: automationReady && draft.enabled, dreamEnabled: automationReady && draft.dreamEnabled })}</span>
      </div>
      <div className="inset-group">
        <div className="mem-field">
          <span className="mem-field-label">{L("负责整理的猫猫", "Organizer cat")}</span>
          {readyAgents.length === 0 ? (
            <div className="mem-empty-box">
              <span>{L("还没有可用的团队成员，自动摘要与自动做梦暂不可用。", "No team member is ready. Auto summary and Auto Dream are unavailable.")}</span>
              <button type="button" className="btn btn-sm" onClick={onOpenMembers}>
                <Plus size={13} /><span>{L("前往 设置 → 团队成员", "Open Settings → Team members")}</span>
              </button>
            </div>
          ) : (
            <>
              <div className="mem-cats" role="group" aria-label={L("负责整理的猫猫", "Organizer cat")}>
                {readyAgents.map((agent) => (
                  <button key={agent.id} type="button" disabled={saving} className={`mem-cat-btn${draft.agentId === agent.id ? " is-selected" : ""}`} aria-pressed={draft.agentId === agent.id} title={agentName(agent)} onClick={() => onSelectAgent(agent.id)}>
                    <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} /><span>{agentName(agent)}</span>
                  </button>
                ))}
              </div>
              {!selectedAgent && (
                <div className="mem-note" role="status">
                  {draft.agentId
                    ? L("原先选择的猫猫已不可用，请重新选择一只；自动摘要与自动做梦暂不可用。", "The previous cat is unavailable. Choose another to enable Auto summary and Auto Dream.")
                    : L("先选择一只猫猫，才能开启自动摘要或自动做梦；手动管理记忆不受影响。", "Choose a cat to enable Auto summary or Auto Dream. You can still manage memories manually.")}
                </div>
              )}
            </>
          )}
        </div>
        <div className="inset-div" />
        <div className="mem-row">
          <div className="mem-row-copy"><span>{L("自动摘要", "Auto summary")}</span><small>{L("从对话中提炼值得长期记住的信息", "Extract reusable information from conversations")}</small></div>
          <Switch checked={automationReady && draft.enabled} label={L("自动摘要", "Auto summary")} disabled={saving || !automationReady} onToggle={() => onPatch({ enabled: !draft.enabled })} />
        </div>
        <div className="inset-div" />
        <div className="mem-row">
          <div className="mem-row-copy"><span>{L("自动做梦", "Auto Dream")}</span><small>{L("按周期整理、合并并清理过期记忆", "Periodically merge memories and remove outdated entries")}</small></div>
          <Switch checked={automationReady && draft.dreamEnabled} label={L("自动做梦", "Auto Dream")} disabled={saving || !automationReady} onToggle={() => onPatch({ dreamEnabled: !draft.dreamEnabled })} />
        </div>
        <div className="inset-div" />
        <div className="mem-field">
          <label htmlFor="mem-interval">{L("整理周期（分钟）", "Interval (minutes)")}</label>
          <NumberField id="mem-interval" value={draft.dreamIntervalMinutes} min={1} step={1} unit={L("分钟", "min")} fullWidth disabled={saving} ariaLabel={L("整理周期（分钟）", "Interval (minutes)")} onChange={(next) => onPatch({ dreamIntervalMinutes: next })} />
        </div>
        <div className="inset-div" />
        <div className="mem-warn"><AlertTriangle size={14} /><span>{L("启用自动摘要或自动做梦后，相关对话与记忆内容会交由此猫猫整理。", "When automation is enabled, this cat processes relevant conversations and memories.")}</span></div>
        <div className="inset-div" />
        <div className="mem-save-row">
          <span className={`mem-note${configErr ? " is-err" : saved ? " is-ok" : ""}`} role={configErr ? "alert" : "status"}>
            {configErr || (saved ? L("已保存", "Saved") : isDirty ? L("有未保存修改", "Unsaved changes") : "")}
          </span>
          <button type="button" className="btn btn-sm primary" disabled={saving || !isDirty} onClick={onSave}>
            {saving ? L("保存中…", "Saving…") : L("保存设置", "Save settings")}
          </button>
        </div>
      </div>
    </section>
  );
}

export function MemorySettingsDrawer(props: Props) {
  const { L } = useI18n();
  const { open, status, statusLoading, statusErr, agents, onClose, onStatusChange, onRetryStatus } = props;
  const [draft, setDraft] = useState(() => toMemoryConfigDraft(status?.config));
  const [saving, setSaving] = useState(false);
  const [configErr, setConfigErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const config = status?.config;
  const readyAgents = useMemo(() => readyMemoryAgents(agents), [agents]);
  const configAgentValid = Boolean(findMemoryAgent(readyAgents, config?.agentId ?? ""));
  const selectedAgent = findMemoryAgent(readyAgents, draft.agentId);
  const automationReady = Boolean(selectedAgent);

  useEffect(() => {
    if (!open || !config) return;
    setDraft({ ...toMemoryConfigDraft(config), enabled: configAgentValid && Boolean(config.enabled), dreamEnabled: configAgentValid && Boolean(config.dreamEnabled) });
    setConfigErr(null);
  }, [open, config, configAgentValid]);

  const patch = (values: Partial<typeof draft>) => { setDraft((prev) => ({ ...prev, ...values })); setSaved(false); setConfigErr(null); };
  const close = () => { setSaved(false); onClose(); };
  const selectAgent = (agentId: string) => {
    if (agentId === draft.agentId) return;
    patch(selectedAgent ? { agentId } : { agentId, enabled: false, dreamEnabled: false });
  };
  const handleSave = async () => {
    if (!status || !config) return;
    if ((draft.enabled || draft.dreamEnabled) && !automationReady) return setConfigErr(L("请先选择负责整理的猫猫", "Choose a cat to organize memories"));
    const effectiveEnabled = automationReady && draft.enabled;
    const effectiveDreamEnabled = automationReady && draft.dreamEnabled;
    const minutes = parsePositiveMinutes(draft.dreamIntervalMinutes);
    if (effectiveDreamEnabled && minutes === null) return setConfigErr(L("整理周期需为正整数（分钟）", "Use a positive whole number of minutes"));
    const fallbackMinutes = parsePositiveMinutes(String(config.dreamIntervalMinutes ?? "")) ?? 60;
    const nextConfig: MemoryConfig = { enabled: effectiveEnabled, dreamEnabled: effectiveDreamEnabled, dreamIntervalMinutes: minutes ?? fallbackMinutes, agentId: selectedAgent?.id ?? "" };
    setSaving(true); setConfigErr(null); setSaved(false);
    try { onStatusChange(await api.updateMemoryConfig(nextConfig)); setSaved(true); }
    catch (e) { setConfigErr(errorText(e)); }
    finally { setSaving(false); }
  };

  if (!open) return null;
  const isDirty = isMemoryConfigDirty(draft, config);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
  return createPortal(
    <div className="mem-drawer-layer">
      <div className="mem-drawer-scrim" onMouseDown={close} />
      <aside id="memory-settings-drawer" className="mem-drawer" role="dialog" aria-modal="true" aria-labelledby="mem-drawer-title" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="mem-drawer-head">
          <span id="mem-drawer-title" className="mem-drawer-title">{L("长尾记忆设置", "Long-tail memory settings")}</span>
          <button type="button" className="icon-btn" autoFocus aria-label={L("关闭长尾记忆设置", "Close long-tail memory settings")} onClick={close}><X size={15} /></button>
        </div>
        <div className="mem-drawer-body thin-scroll">
          {statusErr && (
            <div className="mem-banner is-err" role="alert">
              <span>{L("读取状态失败：", "Could not load status: ")}{statusErr}</span>
              <button type="button" className="btn btn-sm ghost" onClick={onRetryStatus}>{L("重试", "Retry")}</button>
            </div>
          )}
          {!status ? (
            <div className="mem-state" role="status">
              {statusLoading
                ? (<><WorkingIndicator tone="inherit" size={17} /><span>{L("正在读取设置…", "Loading settings…")}</span></>)
                : (<><span>{L("暂未读取到长尾记忆状态", "Memory status unavailable")}</span><button type="button" className="btn btn-sm" onClick={onRetryStatus}>{L("重新读取", "Reload")}</button></>)}
            </div>
          ) : (
            <MemoryAutomationSection
              draft={draft} readyAgents={readyAgents} selectedAgent={selectedAgent}
              automationReady={automationReady} saving={saving} configErr={configErr}
              saved={saved} isDirty={isDirty} onSelectAgent={selectAgent} onPatch={patch}
              onSave={() => void handleSave()} onOpenMembers={() => { close(); props.onOpenMembersSettings(); }}
            />
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
