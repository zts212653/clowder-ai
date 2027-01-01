import { Check, ChevronLeft, ExternalLink, History, Pin, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type CompanionMemory } from "../../lib/api";
import {
  describeMemoryPatchTarget,
  formatMemorySnapshotPreview,
  parseMemoryConflict,
  type MemoryConflictPayload,
} from "../../lib/historyConflict";
import { useI18n } from "../../lib/i18n";
import {
  HistoryRestorePanel,
  VersionConflictBox,
  useVersionHistory,
  type HistorySnapshotItem,
} from "../../ui/HistoryRestorePanel";
import { NumberField } from "../../ui/NumberField";
import {
  ALL_TOKEN,
  CompanionAvatarPicker,
  formatRelativeTime,
  getMemoryMaxCharsPresets,
  resolveVisibleIds,
} from "./companionUtils";

type MemoryPatch = Parameters<typeof api.updateCompanionMemory>[1];

interface CompanionMemoryEditorProps {
  memory: CompanionMemory;
  agents: Agent[];
  mainAgent?: Agent;
  onBack: () => void;
  /** Reports whether leaving now would lose something. */
  onBlockedChange: (blocked: boolean) => void;
  /** The panel was asked to show something else and waits for the draft to be settled. */
  jumpHeld: boolean;
  onCancelJump: () => void;
  onMemoryUpdated: (updated: CompanionMemory) => void;
  onPatchMemory: (id: string, patch: MemoryPatch) => Promise<CompanionMemory>;
  onDeleteMemory: (id: string) => Promise<void>;
}

type MemoryConflictState = {
  kind: "patch" | "restore";
  payload: MemoryConflictPayload;
  patch?: MemoryPatch;
  snapshotVersion?: number;
  targetText: string;
};

const makeMemorySig = (m: Pick<CompanionMemory, "id" | "title" | "content" | "prompt" | "maxChars" | "version">) =>
  JSON.stringify([m.id, m.title, m.content, m.prompt, m.maxChars, m.version ?? 0]);

function useCompanionMemoryDraft({
  memory, agents, onBack, onBlockedChange, jumpHeld, onCancelJump, onMemoryUpdated, onPatchMemory,
}: Omit<CompanionMemoryEditorProps, "mainAgent" | "onDeleteMemory">) {
  const { L, resolvedLocale } = useI18n();
  const [draftTitle, setDraftTitle] = useState(memory.title);
  const [draftContent, setDraftContent] = useState(memory.content);
  const [draftPrompt, setDraftPrompt] = useState(memory.prompt);
  const [draftMaxChars, setDraftMaxChars] = useState(memory.maxChars);
  const [version, setVersion] = useState(memory.version ?? 0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<MemoryConflictState | null>(null);
  const [confirmBack, setConfirmBack] = useState(false);
  const inFlightRef = useRef(false);

  const isDirty =
    draftTitle !== memory.title ||
    draftContent !== memory.content ||
    draftPrompt !== memory.prompt ||
    draftMaxChars !== memory.maxChars;
  const blocked = isDirty || saving || Boolean(conflict);
  const inputsDisabled = saving || Boolean(conflict);
  const titleEmpty = !draftTitle.trim();
  const charCount = Array.from(draftContent.trim()).length;
  const overBy = charCount - draftMaxChars;
  const isOverLimit = overBy > 0;
  const pct = Math.min(100, Math.round((charCount / Math.max(1, draftMaxChars)) * 100));

  const history = useVersionHistory(memory.id, async () => {
    const view = await api.getCompanionMemoryHistory(memory.id);
    return (view.history ?? []).map((snap) => ({
      version: snap.version, savedAt: snap.savedAt, reason: snap.reason,
      preview: formatMemorySnapshotPreview(snap, resolvedLocale),
    }));
  });

  const serverSig = makeMemorySig(memory);
  const syncedSigRef = useRef(serverSig);
  useEffect(() => {
    if (serverSig === syncedSigRef.current || blocked) return;
    syncedSigRef.current = serverSig;
    setDraftTitle(memory.title);
    setDraftContent(memory.content);
    setDraftPrompt(memory.prompt);
    setDraftMaxChars(memory.maxChars);
    setVersion(memory.version ?? 0);
    setSaveError(null);
  }, [serverSig, memory.title, memory.content, memory.prompt, memory.maxChars, memory.version, blocked]);

  const applyUpdated = useCallback((updated: CompanionMemory) => {
    syncedSigRef.current = makeMemorySig(updated);
    setDraftTitle(updated.title);
    setDraftContent(updated.content);
    setDraftPrompt(updated.prompt);
    setDraftMaxChars(updated.maxChars);
    setVersion(updated.version ?? 0);
    setConflict(null);
  }, []);

  const runWrite = useCallback(async (
    exec: () => Promise<CompanionMemory>,
    onConflict: (payload: MemoryConflictPayload) => MemoryConflictState,
    notifyParent = false,
    restoringVersion?: number,
  ): Promise<boolean> => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    if (restoringVersion !== undefined) history.setRestoringVersion(restoringVersion);
    try {
      const updated = await exec();
      if (notifyParent) onMemoryUpdated(updated);
      applyUpdated(updated);
      history.refreshIfOpen();
      return true;
    } catch (e) {
      const c = parseMemoryConflict(e);
      if (c) setConflict(onConflict(c));
      else setSaveError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      inFlightRef.current = false;
      setSaving(false);
      if (restoringVersion !== undefined) history.setRestoringVersion(null);
    }
  }, [applyUpdated, history, onMemoryUpdated]);

  const sendPatch = useCallback((patch: MemoryPatch, expectedVersion = version) =>
    runWrite(
      () => onPatchMemory(memory.id, { ...patch, expectedVersion }),
      (payload) => ({ kind: "patch", payload, patch, targetText: describeMemoryPatchTarget(patch, patch.content ?? draftContent, resolvedLocale) }),
    ), [memory.id, onPatchMemory, version, draftContent, resolvedLocale, runWrite]);

  const handleRestore = (item: HistorySnapshotItem, expectedVersion = version) =>
    runWrite(
      () => api.restoreCompanionMemory(memory.id, { snapshotVersion: item.version, expectedVersion }),
      (payload) => ({ kind: "restore", payload, snapshotVersion: item.version, targetText: item.preview }),
      true,
      item.version,
    );

  const handleSaveDraft = useCallback(async (): Promise<boolean> => {
    if (isOverLimit || titleEmpty) return false;
    if (!isDirty) return true;
    const trimmedTitle = draftTitle.trim();
    const patch: MemoryPatch = {};
    if (trimmedTitle !== memory.title) patch.title = trimmedTitle;
    if (draftContent !== memory.content) patch.content = draftContent;
    if (draftPrompt !== memory.prompt) patch.prompt = draftPrompt;
    if (draftMaxChars !== memory.maxChars) patch.maxChars = draftMaxChars;
    return sendPatch(patch);
  }, [isOverLimit, titleEmpty, isDirty, draftTitle, draftContent, draftPrompt, draftMaxChars, memory, sendPatch]);

  const handleDiscard = () => {
    setDraftTitle(memory.title);
    setDraftContent(memory.content);
    setDraftPrompt(memory.prompt);
    setDraftMaxChars(memory.maxChars);
    setConflict(null);
    setSaveError(null);
  };

  const handleKeepLatest = () => {
    if (!conflict) return;
    const latest: CompanionMemory = { ...memory, content: conflict.payload.currentContent, version: conflict.payload.currentVersion };
    onMemoryUpdated(latest);
    applyUpdated(latest);
    setSaveError(null);
    history.refreshIfOpen();
  };

  const handleOverwriteConflict = () => {
    if (!conflict) return;
    if (conflict.kind === "restore" && conflict.snapshotVersion !== undefined) {
      void handleRestore({ version: conflict.snapshotVersion, savedAt: "", preview: conflict.targetText }, conflict.payload.currentVersion);
    } else if (conflict.kind === "patch" && conflict.patch) {
      void sendPatch(conflict.patch, conflict.payload.currentVersion);
    }
  };

  const handleToggleAgent = (agentId: string) => {
    if (blocked) return;
    const current = resolveVisibleIds(memory, agents);
    const nextIds = current.includes(agentId) ? current.filter((id) => id !== agentId) : [...current, agentId];
    const normalized = agents.length > 0 && nextIds.length === agents.length ? [ALL_TOKEN] : nextIds;
    void sendPatch({ visibleAgents: normalized });
  };

  const handleRequestBack = () => {
    if (blocked) { setConfirmBack(true); return; }
    setConfirmBack(false);
    onBack();
  };

  useEffect(() => {
    if (!blocked && confirmBack) setConfirmBack(false);
  }, [blocked, confirmBack]);

  useEffect(() => {
    onBlockedChange(blocked);
    return () => onBlockedChange(false);
  }, [blocked, onBlockedChange]);

  const handleStay = () => {
    setConfirmBack(false);
    onCancelJump();
  };

  /** Once the draft is settled a held jump goes ahead by itself; otherwise return to the list. */
  const handleLeave = () => {
    setConfirmBack(false);
    if (!jumpHeld) onBack();
  };

  const guardHint = L("请先保存或放弃当前修改", "Save or discard your current changes first");
  return {
    draftTitle, setDraftTitle, draftContent, setDraftContent, draftPrompt, setDraftPrompt,
    draftMaxChars, setDraftMaxChars, saving, saveError, setSaveError, conflict, confirmLeave: confirmBack || jumpHeld,
    isDirty, blocked, inputsDisabled, titleEmpty, charCount, overBy, isOverLimit, pct, guardHint, history,
    sendPatch, handleRestore, handleSaveDraft, handleDiscard, handleKeepLatest,
    handleOverwriteConflict, handleToggleAgent, handleRequestBack, handleStay, handleLeave,
  };
}

function CompanionMemoryHeader({
  memory, blocked, saving, guardHint, historyOpen, onRequestBack, onTogglePin, onToggleHistory, onClear, onDelete,
}: {
  memory: CompanionMemory;
  blocked: boolean;
  saving: boolean;
  guardHint: string;
  historyOpen: boolean;
  onRequestBack: () => void;
  onTogglePin: () => void;
  onToggleHistory: () => void;
  onClear: () => void;
  onDelete: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="comp-sub-head">
      <button type="button" className="comp-back-btn" onClick={onRequestBack}>
        <ChevronLeft size={15} />
        <span>{L(`记忆 / ${memory.title}`, `Living Memory / ${memory.title}`)}</span>
      </button>
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <button
          type="button" className={`hist-pin-btn${memory.pinned ? " is-pinned" : ""}`}
          aria-pressed={Boolean(memory.pinned)} disabled={blocked}
          title={blocked ? guardHint : memory.pinned ? L("取消固定", "Unpin") : L("固定此记忆", "Pin this memory")}
          onClick={onTogglePin}
        >
          <Pin size={11} />
          <span>{memory.pinned ? L("已固定", "Pinned") : L("固定", "Pin")}</span>
        </button>
        <button type="button" className="comp-tiny-btn" onClick={onToggleHistory}>
          <History size={12} />
          <span>{historyOpen ? L("收起历史", "Hide") : L("历史", "History")}</span>
        </button>
        <button type="button" className="comp-tiny-btn" disabled={blocked} onClick={onClear}>
          {L("清空", "Clear")}
        </button>
        <button
          type="button" className="comp-tiny-btn is-danger" disabled={saving}
          title={L("删除这条记忆", "Delete this memory")} aria-label={L("删除这条记忆", "Delete this memory")}
          onClick={onDelete}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

function CompanionMemoryMetaSection({
  memory, draftPrompt, draftMaxChars, presets, blocked, inputsDisabled, guardHint,
  onChangePrompt, onChangeMaxChars, onToggleAutoUpdate, onToggleSyncCli,
}: {
  memory: CompanionMemory;
  draftPrompt: string;
  draftMaxChars: number;
  presets: ReturnType<typeof getMemoryMaxCharsPresets>;
  blocked: boolean;
  inputsDisabled: boolean;
  guardHint: string;
  onChangePrompt: (val: string) => void;
  onChangeMaxChars: (next: number) => void;
  onToggleAutoUpdate: () => void;
  onToggleSyncCli: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div>
        <div className="comp-field-label">
          <span>{L("整理要求", "Organize prompt")}</span>
          <span>{L("字数上限", "Character limit")}</span>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <input className="comp-input" style={{ flex: 1 }} disabled={inputsDisabled} value={draftPrompt} onChange={(e) => onChangePrompt(e.target.value)} />
          <NumberField
            value={draftMaxChars} min={60} max={1200} step={20} unit={L("字", "chars")} variant="card"
            popTitle={L("常用字数上限", "Common length limits")} rangeHint={L("60 – 1200 字", "60 – 1200 chars")}
            presets={presets} slider={{ min: 60, max: 800, step: 20 }} disabled={inputsDisabled}
            ariaLabel={L("字数上限", "Character limit")} onChange={onChangeMaxChars} onCommit={onChangeMaxChars}
          />
        </div>
      </div>

      <div>
        <div className="comp-inset-row">
          <div className="comp-inset-text">
            <span className="comp-inset-title">{L("允许主猫自动更新", "Allow Main Cat auto-updates")}</span>
            <span className="comp-inset-sub">{L("关闭后仅手动编辑，主猫只读不改", "Manual edits only when off; Main Cat reads without modifying")}</span>
          </div>
          <button
            type="button" role="switch" aria-checked={memory.autoUpdate} disabled={blocked}
            title={blocked ? guardHint : undefined} className={`toggle-switch${memory.autoUpdate ? " is-on" : ""}`}
            onClick={onToggleAutoUpdate}
          />
        </div>
        <div className="comp-inset-row">
          <div className="comp-inset-text">
            <span className="comp-inset-title">{L("同步到外部 CLI", "Sync to external CLIs")}</span>
            <span className="comp-inset-sub">{L("经资源库同步给本机终端 CLI", "Syncs to local terminal CLIs via Library")}</span>
          </div>
          <button
            type="button" role="switch" aria-checked={memory.syncCli} disabled={blocked}
            title={blocked ? guardHint : undefined} className={`toggle-switch${memory.syncCli ? " is-on" : ""}`}
            onClick={onToggleSyncCli}
          />
        </div>
      </div>

      {memory.sources.length > 0 && (
        <div>
          <div className="comp-field-label"><span>{L("线索来源", "Sources")}</span></div>
          <div className="comp-ev-wrap">
            {memory.sources.map((src) => (
              <span key={src} className="comp-ev-pill"><ExternalLink size={11} /><span>{src}</span></span>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** A jump from the chat can arrive while the editor is scrolled past the question. */
const revealGuard = (el: HTMLElement | null) => {
  el?.scrollIntoView({ block: "nearest" });
};

export function CompanionMemoryEditor(props: CompanionMemoryEditorProps) {
  const { memory, agents, mainAgent, onDeleteMemory } = props;
  const { L, resolvedLocale } = useI18n();
  const presets = useMemo(() => getMemoryMaxCharsPresets(resolvedLocale), [resolvedLocale]);
  const d = useCompanionMemoryDraft(props);
  const saveBlocked = d.saving || d.isOverLimit || d.titleEmpty || Boolean(d.conflict);

  return (
    <div className="comp-subpage">
      <CompanionMemoryHeader
        memory={memory} blocked={d.blocked} saving={d.saving} guardHint={d.guardHint} historyOpen={d.history.open}
        onRequestBack={d.handleRequestBack}
        onTogglePin={() => void d.sendPatch({ pinned: !memory.pinned })}
        onToggleHistory={d.history.toggle}
        onClear={() => void d.sendPatch({ content: "" })}
        onDelete={() => void onDeleteMemory(memory.id)}
      />

      <div className="comp-sub-body">
        {d.confirmLeave && (
          <div ref={revealGuard} className="agent-profile-switch-guard" role="alertdialog" aria-label={L("离开前确认", "Confirm leaving editor")}>
            <span>{L("当前记忆有未保存修改或冲突，离开前请选择处理方式", "This memory has unsaved changes or a conflict before leaving")}</span>
            <div className="agent-profile-switch-actions">
              <button type="button" className="btn subtle btn-sm" disabled={d.saving} onClick={d.handleStay}>
                {L("留在本页", "Stay here")}
              </button>
              <button type="button" className="btn subtle btn-sm" disabled={d.saving} onClick={() => { d.handleDiscard(); d.handleLeave(); }}>
                {L("放弃草稿并离开", "Discard & leave")}
              </button>
              <button type="button" className="btn primary btn-sm" disabled={saveBlocked} onClick={() => { void d.handleSaveDraft().then((ok) => { if (ok) d.handleLeave(); }); }}>
                {d.saving ? L("保存中…", "Saving…") : L("保存并离开", "Save & leave")}
              </button>
            </div>
          </div>
        )}

        {d.isDirty && !d.conflict && !d.confirmLeave && (
          <div className="hist-guard-hint" role="status">{d.guardHint}</div>
        )}

        {d.conflict && (
          <VersionConflictBox
            kind={d.conflict.kind}
            title={L(`版本已更新（当前 v${d.conflict.payload.currentVersion}），请先处理冲突`, `Version changed (now v${d.conflict.payload.currentVersion}) — resolve conflict`)}
            currentLabel={L(`服务器最新版 v${d.conflict.payload.currentVersion}`, `Server latest v${d.conflict.payload.currentVersion}`)}
            currentText={d.conflict.payload.currentContent}
            targetLabel={d.conflict.kind === "restore" ? L(`快照 v${d.conflict.snapshotVersion ?? ""}`, `Snapshot v${d.conflict.snapshotVersion ?? ""}`) : L("我的修改", "My edits")}
            targetText={d.conflict.targetText}
            busy={d.saving}
            onKeepCurrent={d.handleKeepLatest}
            onOverwriteWithSnapshot={d.handleOverwriteConflict}
          />
        )}

        {d.history.open && (
          <HistoryRestorePanel
            title={L("记忆历史快照", "Memory version history")}
            items={d.history.items} loading={d.history.loading} error={d.history.error}
            restoringVersion={d.history.restoringVersion}
            restoreDisabled={d.blocked} restoreDisabledTitle={d.guardHint}
            onRetry={() => void d.history.load()}
            onClose={() => d.history.setOpen(false)}
            onRestore={(item) => void d.handleRestore(item)}
          />
        )}

        <div>
          <input className="comp-title-input" disabled={d.inputsDisabled} value={d.draftTitle} onChange={(e) => d.setDraftTitle(e.target.value)} />
          {d.titleEmpty && (
            <div className="comp-field-error" role="alert">{L("标题不能为空", "Title cannot be empty")}</div>
          )}
          <div className="comp-sub-meta">
            {L(`更新于 ${formatRelativeTime(memory.updatedAt, resolvedLocale)}`, `Updated ${formatRelativeTime(memory.updatedAt, resolvedLocale)}`)}
          </div>
        </div>

        <div>
          <div className="comp-field-label">
            <span>{L("哪些猫可见", "Visible to")}</span>
            <div style={{ display: "flex", gap: 4 }}>
              <button type="button" className="comp-tiny-btn" disabled={d.blocked} onClick={() => void d.sendPatch({ visibleAgents: [ALL_TOKEN] })}>{L("全猫", "All")}</button>
              {mainAgent && (
                <button type="button" className="comp-tiny-btn" disabled={d.blocked} onClick={() => void d.sendPatch({ visibleAgents: [mainAgent.id] })}>{L("仅主猫", "Main Cat only")}</button>
              )}
            </div>
          </div>
          <CompanionAvatarPicker agents={agents} selectedIds={resolveVisibleIds(memory, agents)} onToggle={d.handleToggleAgent} />
        </div>

        <div>
          <div className="comp-field-label">
            <span>{L("记忆内容", "Memory content")}</span>
            <span className={`comp-char-stat${d.isOverLimit ? " is-over" : ""}`}>{L(`${d.charCount} / ${d.draftMaxChars} 字`, `${d.charCount} / ${d.draftMaxChars} chars`)}</span>
          </div>
          <textarea
            className={`comp-textarea${d.isOverLimit ? " is-over" : ""}`}
            aria-invalid={d.isOverLimit || undefined} disabled={d.inputsDisabled} value={d.draftContent}
            placeholder={L("暂无记录", "No notes yet")}
            onChange={(e) => { d.setDraftContent(e.target.value); if (d.saveError) d.setSaveError(null); }}
          />
          <div className="comp-prog-track"><div className={`comp-prog-fill${d.isOverLimit ? " is-over" : ""}`} style={{ width: `${d.pct}%` }} /></div>
          {(d.isOverLimit || d.saveError) && (
            <div className="comp-field-error" role="alert">
              {d.isOverLimit
                ? L(`已超出上限 ${d.overBy} 字，未保存；请精简内容或调高下方字数上限`, `Over limit by ${d.overBy} chars (not saved) — shorten text or raise the limit below`)
                : d.saveError}
            </div>
          )}
          {d.isDirty && (
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 8 }}>
              <button type="button" className="comp-tiny-btn" disabled={d.saving} onClick={d.handleDiscard}>{L("放弃修改", "Discard")}</button>
              <button type="button" className="btn primary btn-sm" disabled={saveBlocked} onClick={() => void d.handleSaveDraft()}>
                <Check size={12} />
                <span>{d.saving ? L("保存中…", "Saving…") : L("保存修改", "Save")}</span>
              </button>
            </div>
          )}
        </div>

        <CompanionMemoryMetaSection
          memory={memory} draftPrompt={d.draftPrompt} draftMaxChars={d.draftMaxChars} presets={presets}
          blocked={d.blocked} inputsDisabled={d.inputsDisabled} guardHint={d.guardHint}
          onChangePrompt={d.setDraftPrompt}
          onChangeMaxChars={(next) => { d.setDraftMaxChars(next); if (d.saveError) d.setSaveError(null); }}
          onToggleAutoUpdate={() => void d.sendPatch({ autoUpdate: !memory.autoUpdate })}
          onToggleSyncCli={() => void d.sendPatch({ syncCli: !memory.syncCli })}
        />
      </div>
    </div>
  );
}
