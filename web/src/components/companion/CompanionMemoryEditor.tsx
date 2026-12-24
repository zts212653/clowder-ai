import { ChevronLeft, ExternalLink, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, CompanionMemory } from "../../lib/api";
import type { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../../ui/NumberField";
import {
  ALL_TOKEN,
  CompanionAvatarPicker,
  formatRelativeTime,
  getMemoryMaxCharsPresets,
  resolveVisibleIds,
} from "./companionUtils";

interface CompanionMemoryEditorProps {
  memory: CompanionMemory;
  agents: Agent[];
  mainAgent?: Agent;
  onBack: () => void;
  onPatchMemory: (
    id: string,
    patch: Parameters<typeof api.updateCompanionMemory>[1],
  ) => Promise<void>;
  onToggleMemoryAgent: (mem: CompanionMemory, agentId: string) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
}

function CompanionMemoryVisibilitySection({
  memory,
  agents,
  mainAgent,
  onPatchMemory,
  onToggleMemoryAgent,
}: {
  memory: CompanionMemory;
  agents: Agent[];
  mainAgent?: Agent;
  onPatchMemory: CompanionMemoryEditorProps["onPatchMemory"];
  onToggleMemoryAgent: CompanionMemoryEditorProps["onToggleMemoryAgent"];
}) {
  const { L } = useI18n();
  return (
    <div>
      <div className="comp-field-label">
        <span>{L("哪些猫可见", "Visible to")}</span>
        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            className="comp-tiny-btn"
            onClick={() => void onPatchMemory(memory.id, { visibleAgents: [ALL_TOKEN] })}
          >
            {L("全猫", "All")}
          </button>
          {mainAgent && (
            <button
              type="button"
              className="comp-tiny-btn"
              onClick={() => void onPatchMemory(memory.id, { visibleAgents: [mainAgent.id] })}
            >
              {L("仅主猫", "Main Cat only")}
            </button>
          )}
        </div>
      </div>
      <CompanionAvatarPicker
        agents={agents}
        selectedIds={resolveVisibleIds(memory, agents)}
        onToggle={(aid) => void onToggleMemoryAgent(memory, aid)}
      />
    </div>
  );
}

function CompanionMemoryContentSection({
  memory,
  draftContent,
  draftMaxChars,
  saveError,
  onDraftContentChange,
  onPatchMemory,
}: {
  memory: CompanionMemory;
  draftContent: string;
  draftMaxChars: number;
  saveError: string | null;
  onDraftContentChange: (next: string) => void;
  onPatchMemory: CompanionMemoryEditorProps["onPatchMemory"];
}) {
  const { L } = useI18n();
  const charCount = Array.from(draftContent.trim()).length;
  const overBy = charCount - draftMaxChars;
  const isOverLimit = overBy > 0;
  const pct = Math.min(100, Math.round((charCount / Math.max(1, draftMaxChars)) * 100));

  return (
    <div>
      <div className="comp-field-label">
        <span>{L("记忆内容", "Memory content")}</span>
        <span className={`comp-char-stat${isOverLimit ? " is-over" : ""}`}>
          {L(`${charCount} / ${draftMaxChars} 字`, `${charCount} / ${draftMaxChars} chars`)}
        </span>
      </div>
      <textarea
        className={`comp-textarea${isOverLimit ? " is-over" : ""}`}
        aria-invalid={isOverLimit || undefined}
        value={draftContent}
        placeholder={L(
          "暂无记录，等聊天中自然浮现",
          "No notes yet — will fill in naturally as you chat",
        )}
        onChange={(e) => onDraftContentChange(e.target.value)}
        onBlur={() => {
          if (isOverLimit) return;
          if (draftContent !== memory.content) {
            void onPatchMemory(memory.id, { content: draftContent });
          }
        }}
      />
      <div className="comp-prog-track">
        <div className={`comp-prog-fill${isOverLimit ? " is-over" : ""}`} style={{ width: `${pct}%` }} />
      </div>
      {(isOverLimit || saveError) && (
        <div className="comp-field-error" role="alert">
          {isOverLimit
            ? L(
                `已超出上限 ${overBy} 字，未保存；请精简内容或调高下方字数上限`,
                `Over limit by ${overBy} chars (not saved) — shorten text or raise the limit below`,
              )
            : saveError}
        </div>
      )}
    </div>
  );
}

function CompanionMemoryToggles({
  memory,
  onPatchMemory,
}: {
  memory: CompanionMemory;
  onPatchMemory: CompanionMemoryEditorProps["onPatchMemory"];
}) {
  const { L } = useI18n();
  return (
    <div className="comp-inset-group">
      <div className="comp-inset-row">
        <div className="comp-inset-text">
          <span className="comp-inset-title">
            {L("允许主猫自动更新", "Allow Main Cat auto-updates")}
          </span>
          <span className="comp-inset-sub">
            {L(
              "关闭后仅手动编辑，主猫只读不改",
              "Manual edits only when off; Main Cat reads without modifying",
            )}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={memory.autoUpdate}
          className={`toggle-switch${memory.autoUpdate ? " is-on" : ""}`}
          onClick={() => void onPatchMemory(memory.id, { autoUpdate: !memory.autoUpdate })}
        />
      </div>
      <div className="comp-inset-row">
        <div className="comp-inset-text">
          <span className="comp-inset-title">{L("同步到外部 CLI", "Sync to external CLIs")}</span>
          <span className="comp-inset-sub">
            {L("经资源库同步给本机终端 CLI", "Syncs to local terminal CLIs via Library")}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={memory.syncCli}
          className={`toggle-switch${memory.syncCli ? " is-on" : ""}`}
          onClick={() => void onPatchMemory(memory.id, { syncCli: !memory.syncCli })}
        />
      </div>
    </div>
  );
}

function CompanionMemoryPromptSection({
  memory,
  draftContent,
  draftPrompt,
  draftMaxChars,
  presets,
  onPromptChange,
  onMaxCharsChange,
  onPatchMemory,
}: {
  memory: CompanionMemory;
  draftContent: string;
  draftPrompt: string;
  draftMaxChars: number;
  presets: ReturnType<typeof getMemoryMaxCharsPresets>;
  onPromptChange: (next: string) => void;
  onMaxCharsChange: (next: number) => void;
  onPatchMemory: CompanionMemoryEditorProps["onPatchMemory"];
}) {
  const { L } = useI18n();
  return (
    <div>
      <div className="comp-field-label">
        <span>{L("整理要求", "Organize prompt")}</span>
        <span>{L("字数上限", "Character limit")}</span>
      </div>
      <div style={{ display: "flex", gap: 7 }}>
        <input
          className="comp-input"
          style={{ flex: 1 }}
          value={draftPrompt}
          onChange={(e) => onPromptChange(e.target.value)}
          onBlur={() => {
            if (draftPrompt !== memory.prompt) {
              void onPatchMemory(memory.id, { prompt: draftPrompt });
            }
          }}
        />
        <NumberField
          value={draftMaxChars}
          min={60}
          max={1200}
          step={20}
          unit={L("字", "chars")}
          variant="card"
          popTitle={L("常用字数上限", "Common length limits")}
          rangeHint={L("60 – 1200 字", "60 – 1200 chars")}
          presets={presets}
          slider={{ min: 60, max: 800, step: 20 }}
          ariaLabel={L("字数上限", "Character limit")}
          onChange={onMaxCharsChange}
          onCommit={(next) => {
            if (next === memory.maxChars) return;
            const trimmedLen = Array.from(draftContent.trim()).length;
            if (draftContent !== memory.content && trimmedLen <= next) {
              void onPatchMemory(memory.id, { maxChars: next, content: draftContent });
            } else {
              void onPatchMemory(memory.id, { maxChars: next });
            }
          }}
        />
      </div>
    </div>
  );
}

function CompanionMemoryHeader({
  memory,
  onBack,
  onClear,
  onDelete,
}: {
  memory: CompanionMemory;
  onBack: () => void;
  onClear: () => void;
  onDelete: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="comp-sub-head">
      <button type="button" className="comp-back-btn" onClick={onBack}>
        <ChevronLeft size={15} />
        <span>{L(`记忆 / ${memory.title}`, `Living Memory / ${memory.title}`)}</span>
      </button>
      <div style={{ display: "flex", gap: 2 }}>
        <button type="button" className="comp-tiny-btn" onClick={onClear}>
          {L("清空", "Clear")}
        </button>
        <button
          type="button"
          className="comp-tiny-btn is-danger"
          title={L("删除这条记忆", "Delete this memory")}
          aria-label={L("删除这条记忆", "Delete this memory")}
          onClick={onDelete}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

export function CompanionMemoryEditor({
  memory,
  agents,
  mainAgent,
  onBack,
  onPatchMemory,
  onToggleMemoryAgent,
  onDeleteMemory,
}: CompanionMemoryEditorProps) {
  const { L, resolvedLocale } = useI18n();
  const memoryMaxCharsPresets = useMemo(() => getMemoryMaxCharsPresets(resolvedLocale), [resolvedLocale]);

  const [draftTitle, setDraftTitle] = useState(memory.title);
  const [draftContent, setDraftContent] = useState(memory.content);
  const [draftPrompt, setDraftPrompt] = useState(memory.prompt);
  const [draftMaxChars, setDraftMaxChars] = useState(memory.maxChars);
  const [saveError, setSaveError] = useState<string | null>(null);

  const lastSyncKeyRef = useRef(`${memory.id}:${memory.updatedAt}`);
  useEffect(() => {
    const syncKey = `${memory.id}:${memory.updatedAt}`;
    if (lastSyncKeyRef.current === syncKey) return;
    lastSyncKeyRef.current = syncKey;
    setDraftTitle(memory.title);
    setDraftContent(memory.content);
    setDraftPrompt(memory.prompt);
    setDraftMaxChars(memory.maxChars);
    setSaveError(null);
  }, [memory.id, memory.updatedAt, memory.title, memory.content, memory.prompt, memory.maxChars]);

  const commitPatch: CompanionMemoryEditorProps["onPatchMemory"] = async (id, patch) => {
    try {
      await onPatchMemory(id, patch);
      setSaveError(null);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="comp-subpage">
      <CompanionMemoryHeader
        memory={memory}
        onBack={onBack}
        onClear={() => {
          setDraftContent("");
          setSaveError(null);
          void commitPatch(memory.id, { content: "" });
        }}
        onDelete={() => void onDeleteMemory(memory.id)}
      />

      <div className="comp-sub-body">
        <div>
          <input
            className="comp-title-input"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={() => {
              const trimmed = draftTitle.trim();
              if (trimmed && trimmed !== memory.title) void commitPatch(memory.id, { title: trimmed });
            }}
          />
          <div className="comp-sub-meta">
            {L(
              `更新于 ${formatRelativeTime(memory.updatedAt, resolvedLocale)}`,
              `Updated ${formatRelativeTime(memory.updatedAt, resolvedLocale)}`,
            )}
          </div>
        </div>
        <CompanionMemoryVisibilitySection memory={memory} agents={agents} mainAgent={mainAgent} onPatchMemory={commitPatch} onToggleMemoryAgent={onToggleMemoryAgent} />
        <CompanionMemoryContentSection
          memory={memory}
          draftContent={draftContent}
          draftMaxChars={draftMaxChars}
          saveError={saveError}
          onDraftContentChange={(next) => {
            setDraftContent(next);
            if (saveError) setSaveError(null);
          }}
          onPatchMemory={commitPatch}
        />
        <CompanionMemoryPromptSection
          memory={memory}
          draftContent={draftContent}
          draftPrompt={draftPrompt}
          draftMaxChars={draftMaxChars}
          presets={memoryMaxCharsPresets}
          onPromptChange={setDraftPrompt}
          onMaxCharsChange={(next) => {
            setDraftMaxChars(next);
            if (saveError) setSaveError(null);
          }}
          onPatchMemory={commitPatch}
        />
        <CompanionMemoryToggles memory={memory} onPatchMemory={commitPatch} />
        {memory.sources.length > 0 && (
          <div>
            <div className="comp-field-label"><span>{L("线索来源", "Sources")}</span></div>
            <div className="comp-ev-wrap">
              {memory.sources.map((src) => (
                <span key={src} className="comp-ev-pill">
                  <ExternalLink size={11} />
                  <span>{src}</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
