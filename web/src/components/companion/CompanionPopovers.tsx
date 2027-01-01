import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { api, Agent, CompanionMemory, CompanionSnapshot } from "../../lib/api";
import { buildVisibleAgentsPatch } from "../../lib/historyConflict";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../../ui/NumberField";
import {
  ALL_TOKEN,
  CompanionAvatarPicker,
  getMemoryMaxCharsPresets,
  resolveVisibleIds,
} from "./companionUtils";

export function CompanionRhythmPopover({
  config,
  onPatchConfig,
}: {
  config: CompanionSnapshot["config"];
  onPatchConfig: (patch: Parameters<typeof api.updateCompanionConfig>[0]) => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div
      className="comp-popover"
      role="dialog"
      aria-label={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
    >
      <div className="comp-pop-title">
        {L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <span style={{ fontSize: "var(--text-sm)", color: "var(--ink)" }}>
          {L("后台自动整理", "Auto-organize in background")}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={config.autoOrganize}
          className={`toggle-switch${config.autoOrganize ? " is-on" : ""}`}
          onClick={() => void onPatchConfig({ autoOrganize: !config.autoOrganize })}
        />
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <span style={{ fontSize: "var(--text-sm)", color: "var(--ink)" }}>
          {L("感知本机外部 CLI 会话", "Read local external CLI sessions")}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={config.scanExternalCli !== false}
          className={`toggle-switch${config.scanExternalCli !== false ? " is-on" : ""}`}
          onClick={() => void onPatchConfig({ scanExternalCli: config.scanExternalCli === false })}
        />
      </div>
      <div>
        <div className="comp-field-label">
          <span>{L("自动整理频率", "Organize frequency")}</span>
        </div>
        <div className="seg seg-sm seg-full">
          {[
            { label: L("每 2 小时", "Every 2h"), hours: 2 },
            { label: L("每 4 小时", "Every 4h"), hours: 4 },
            { label: L("每日 1 次", "Daily"), hours: 24 },
          ].map((opt) => (
            <button
              key={opt.hours}
              type="button"
              className={`seg-btn${config.intervalHours === opt.hours ? " is-active" : ""}`}
              onClick={() => void onPatchConfig({ intervalHours: opt.hours })}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-3)", marginTop: 4 }}>
          {L(
            "仅在有新对话、新见闻/外部 CLI 增量或挂念到期时触发，无动静不耗额度。",
            "Only runs on new chats, clips/external CLI updates, or due follow-ups — zero idle quota usage.",
          )}
        </div>
      </div>
      <div>
        <div className="comp-field-label">
          <span>{L("每日主动开口上限", "Daily proactive check-in limit")}</span>
        </div>
        <div className="seg seg-sm seg-full">
          {[
            { label: L("关闭", "Off"), val: 0 },
            { label: L("1 次", "1 / day"), val: 1 },
            { label: L("2 次", "2 / day"), val: 2 },
            { label: L("3 次", "3 / day"), val: 3 },
          ].map((opt) => (
            <button
              key={opt.val}
              type="button"
              className={`seg-btn${config.maxProactivePerDay === opt.val ? " is-active" : ""}`}
              onClick={() => void onPatchConfig({ maxProactivePerDay: opt.val })}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-3)", marginTop: 4 }}>
          {L(
            `默认安静，且两次主动开口至少间隔 ${config.proactiveCooldownHours} 小时。`,
            `Quiet by default, with at least ${config.proactiveCooldownHours}h between proactive check-ins.`,
          )}
        </div>
      </div>
    </div>
  );
}

export function CompanionVisibilityPopover({
  memory,
  agents,
  mainAgent,
  onToggleAgent,
  onPatchMemory,
  onClose,
}: {
  memory: CompanionMemory;
  agents: Agent[];
  mainAgent?: Agent;
  onToggleAgent: (mem: CompanionMemory, agentId: string) => Promise<void>;
  onPatchMemory: (
    id: string,
    patch: Parameters<typeof api.updateCompanionMemory>[1],
  ) => Promise<void>;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const [popErr, setPopErr] = useState("");
  const run = (fn: () => Promise<void>) => {
    setPopErr("");
    fn().catch((e) => setPopErr(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div
      className="comp-popover"
      style={{ top: 102 }}
      role="dialog"
      aria-label={L("调整可见成员", "Adjust visible members")}
    >
      <div className="comp-pop-title">
        {L(`「${memory.title}」哪些猫可见`, `Who can see “${memory.title}”`)}
      </div>
      <CompanionAvatarPicker
        agents={agents}
        selectedIds={resolveVisibleIds(memory, agents)}
        onToggle={(aid) => run(() => onToggleAgent(memory, aid))}
      />
      {popErr && <div className="comp-field-error" role="alert">{popErr}</div>}
      <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
        <button
          type="button"
          className="comp-tiny-btn"
          onClick={() => run(() => onPatchMemory(memory.id, buildVisibleAgentsPatch([ALL_TOKEN], memory.version ?? 0)))}
        >
          {L("全猫可见", "All")}
        </button>
        {mainAgent && (
          <button
            type="button"
            className="comp-tiny-btn"
            onClick={() => run(() => onPatchMemory(memory.id, buildVisibleAgentsPatch([mainAgent.id], memory.version ?? 0)))}
          >
            {L("仅主猫", "Main Cat only")}
          </button>
        )}
        <button
          type="button"
          className="comp-tiny-btn is-accent"
          style={{ marginLeft: "auto" }}
          onClick={onClose}
        >
          {L("完成", "Done")}
        </button>
      </div>
    </div>
  );
}

function CompanionNewMemoryFields({
  agents,
  nmTitle,
  nmPrompt,
  nmMax,
  nmCats,
  memoryMaxCharsPresets,
  onTitleChange,
  onPromptChange,
  onMaxChange,
  onToggleCat,
}: {
  agents: Agent[];
  nmTitle: string;
  nmPrompt: string;
  nmMax: number;
  nmCats: string[];
  memoryMaxCharsPresets: ReturnType<typeof getMemoryMaxCharsPresets>;
  onTitleChange: (next: string) => void;
  onPromptChange: (next: string) => void;
  onMaxChange: (next: number) => void;
  onToggleCat: (agentId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div>
        <div className="comp-field-label">
          <span>{L("名称", "Name")}</span>
        </div>
        <input
          className="comp-input"
          autoFocus
          value={nmTitle}
          placeholder={L(
            "例如：消费与财务观 / 亲子陪伴 / 咖啡习惯",
            "e.g. Spending habits / Family time / Coffee preferences",
          )}
          onChange={(e) => onTitleChange(e.target.value)}
        />
      </div>
      <div>
        <div className="comp-field-label">
          <span>{L("整理要求", "Organize prompt")}</span>
        </div>
        <textarea
          className="comp-textarea"
          style={{ minHeight: 68 }}
          value={nmPrompt}
          placeholder={L(
            "告诉主猫平时聊天里重点帮你沉淀什么，无依据时留空。",
            "Tell Main Cat what to distill from everyday chats; leave blank when there's no evidence.",
          )}
          onChange={(e) => onPromptChange(e.target.value)}
        />
      </div>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
        <div>
          <div className="comp-field-label">
            <span>{L("哪些猫可见", "Visible to")}</span>
          </div>
          <CompanionAvatarPicker agents={agents} selectedIds={nmCats} onToggle={onToggleCat} />
        </div>
        <div>
          <div className="comp-field-label">
            <span>{L("字数上限", "Character limit")}</span>
          </div>
          <NumberField
            value={nmMax}
            min={60}
            max={1200}
            step={20}
            unit={L("字", "chars")}
            variant="card"
            popTitle={L("常用字数上限", "Common length limits")}
            rangeHint={L("60 – 1200 字", "60 – 1200 chars")}
            presets={memoryMaxCharsPresets}
            slider={{ min: 60, max: 800, step: 20 }}
            ariaLabel={L("字数上限", "Character limit")}
            onChange={onMaxChange}
          />
        </div>
      </div>
    </>
  );
}

export function CompanionNewMemoryModal({
  open,
  agents,
  mainAgentId,
  onClose,
  onCreate,
}: {
  open: boolean;
  agents: Agent[];
  mainAgentId?: string;
  onClose: () => void;
  onCreate: (draft: {
    title: string;
    prompt: string;
    maxChars: number;
    visibleAgentIds: string[];
  }) => Promise<void>;
}) {
  const { L, resolvedLocale } = useI18n();
  const memoryMaxCharsPresets = useMemo(
    () => getMemoryMaxCharsPresets(resolvedLocale),
    [resolvedLocale],
  );
  const [nmTitle, setNmTitle] = useState("");
  const [nmPrompt, setNmPrompt] = useState("");
  const [nmMax, setNmMax] = useState(160);
  const [nmCats, setNmCats] = useState<string[]>([]);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setNmTitle("");
      setNmPrompt("");
      setNmMax(160);
      setNmCats(mainAgentId ? [mainAgentId] : []);
    }
    wasOpenRef.current = open;
  }, [open, mainAgentId]);

  if (!open) return null;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal comp-modal" role="dialog" aria-label={L("新增记忆主题", "New memory topic")}>
        <div className="modal-head modal-title">
          <span>{L("新增记忆主题", "New Memory Topic")}</span>
          <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <CompanionNewMemoryFields
          agents={agents}
          nmTitle={nmTitle}
          nmPrompt={nmPrompt}
          nmMax={nmMax}
          nmCats={nmCats}
          memoryMaxCharsPresets={memoryMaxCharsPresets}
          onTitleChange={setNmTitle}
          onPromptChange={setNmPrompt}
          onMaxChange={setNmMax}
          onToggleCat={(aid) =>
            setNmCats((prev) => (prev.includes(aid) ? prev.filter((x) => x !== aid) : [...prev, aid]))
          }
        />
        <div className="modal-foot">
          <button type="button" className="btn subtle" onClick={onClose}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!nmTitle.trim()}
            onClick={() =>
              void onCreate({
                title: nmTitle.trim(),
                prompt: nmPrompt.trim(),
                maxChars: nmMax,
                visibleAgentIds: nmCats,
              })
            }
          >
            {L("创建记忆", "Create Memory")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
