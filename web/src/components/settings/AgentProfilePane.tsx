import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type AgentProfile,
  type AgentProfilePatch,
  type CompanionSnapshot,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import {
  formatAgentProfilePromptPreview,
  formatCompanionCadence,
  formatCompanionLastOrganized,
  hasAgentProfileContent,
  normalizeAgentProfile,
  resolveCompanionMainAgentName,
  type AgentProfileFieldKey,
} from "../../lib/agentProfile";
import { buildProfileFromTemplate } from "../../lib/agentTemplates";
import {
  describeProfilePatchTarget,
  formatProfileSnapshotText,
  parseProfileConflict,
  togglePinnedField,
  type ProfileConflictPayload,
} from "../../lib/historyConflict";
import {
  HistoryRestorePanel,
  VersionConflictBox,
  useVersionHistory,
  type HistorySnapshotItem,
} from "../../ui/HistoryRestorePanel";
import {
  AgentProfileEditorCard,
  AgentProfileEmptyCard,
  AgentProfileSyncCard,
  AgentProfileToolbar,
} from "./AgentProfileParts";
import { RoleTemplatePicker } from "./RoleTemplatePicker";
import "./AgentProfilePane.css";

export { formatAgentProfilePromptPreview, hasAgentProfileContent, normalizeAgentProfile };

export interface AgentProfileSaveFeedback {
  saving: boolean;
  notice: string;
  error: string;
}

export interface AgentProfileGuardState {
  blocked: boolean;
  saving: boolean;
  conflict: boolean;
}

export interface AgentProfileGuardHandle {
  isBlocked: () => boolean;
  hasConflict: () => boolean;
  isSaving: () => boolean;
  saveDraft: () => Promise<boolean>;
  discardDraft: () => void;
}

interface AgentProfilePaneProps {
  agent: Agent;
  agents?: Agent[];
  companion?: CompanionSnapshot | null;
  initialOpenRoleTemplates?: boolean;
  guardRef?: React.RefObject<AgentProfileGuardHandle | null>;
  onGuardStateChange?: (state: AgentProfileGuardState) => void;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
  onOrganizeNow?: () => Promise<void> | void;
  onEnableAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
}

type ProfileFields = Record<AgentProfileFieldKey, string>;

type ProfileConflictState = {
  kind: "patch" | "restore";
  payload: ProfileConflictPayload;
  patch?: AgentProfilePatch;
  snapshotVersion?: number;
  targetText: string;
};

const pickFields = (p: AgentProfile): ProfileFields => ({
  summary: p.summary,
  strengths: p.strengths,
  cautions: p.cautions,
  personality: p.personality ?? "",
  moments: p.moments ?? "",
});

const fieldsEqual = (a: ProfileFields, b: ProfileFields) =>
  a.summary === b.summary &&
  a.strengths === b.strengths &&
  a.cautions === b.cautions &&
  a.personality === b.personality &&
  a.moments === b.moments;

function useAgentProfileOrganize({
  agent, companion, filled, mountedRef, onFeedbackRef, onOrganizeNow, onEnableAutoOrganize,
}: {
  agent: Agent;
  companion?: CompanionSnapshot | null;
  filled: boolean;
  mountedRef: React.RefObject<boolean>;
  onFeedbackRef: React.RefObject<((fb: AgentProfileSaveFeedback) => void) | undefined>;
  onOrganizeNow?: () => Promise<void> | void;
  onEnableAutoOrganize?: () => Promise<void> | void;
}) {
  const { L } = useI18n();
  const [triggeringOrganize, setTriggeringOrganize] = useState(false);
  const [enablingAuto, setEnablingAuto] = useState(false);
  const pendingOrganizeRef = useRef<{ beforeAt: string; agentId: string } | null>(null);
  const prevOrganizingRef = useRef(Boolean(companion?.organizing));

  const organizing = Boolean(companion?.organizing);
  const lastOrganizedAt = companion?.config.lastOrganizedAt ?? "";
  const lastOrganizeSummary = companion?.config.lastOrganizeSummary?.trim() ?? "";
  const lastOrganizeError = companion?.config.lastOrganizeError?.trim() ?? "";

  const handleOrganizeNow = async () => {
    if (!onOrganizeNow || organizing || triggeringOrganize) return;
    setTriggeringOrganize(true);
    pendingOrganizeRef.current = { beforeAt: lastOrganizedAt, agentId: agent.id };
    onFeedbackRef.current?.({ saving: false, notice: "", error: "" });
    try {
      await onOrganizeNow();
    } catch (e) {
      pendingOrganizeRef.current = null;
      if (mountedRef.current) onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (mountedRef.current) setTriggeringOrganize(false);
    }
  };

  const handleEnableAutoOrganize = async () => {
    if (!onEnableAutoOrganize || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await onEnableAutoOrganize();
      if (mountedRef.current) onFeedbackRef.current?.({ saving: false, notice: L("已开启主猫自动整理", "Auto-organize enabled"), error: "" });
    } catch (e) {
      if (mountedRef.current) onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (mountedRef.current) setEnablingAuto(false);
    }
  };

  useEffect(() => {
    const wasOrganizing = prevOrganizingRef.current;
    prevOrganizingRef.current = organizing;
    if (!wasOrganizing || organizing || !pendingOrganizeRef.current) return;
    const pending = pendingOrganizeRef.current;
    pendingOrganizeRef.current = null;
    if (lastOrganizeError) return;
    if (lastOrganizedAt === pending.beforeAt && !lastOrganizeSummary) {
      onFeedbackRef.current?.({ saving: false, notice: L("暂无可整理的对话记录", "No conversations to organize yet"), error: "" });
      return;
    }
    onFeedbackRef.current?.({
      saving: false,
      notice: !filled && pending.agentId === agent.id
        ? L(`整理完成，暂无 ${agent.displayName} 的协作实证`, `Organize finished — no evidence for ${agent.displayName} yet`)
        : L("整理完成", "Organize finished"),
      error: "",
    });
  }, [organizing, lastOrganizedAt, lastOrganizeError, lastOrganizeSummary, filled, agent.id, agent.displayName, L, onFeedbackRef]);

  return {
    organizing, enablingAuto, organizeDisabled: organizing || triggeringOrganize,
    lastOrganizeSummary, lastOrganizeError, handleOrganizeNow, handleEnableAutoOrganize,
  };
}

function useAgentProfileController({
  agent, initialOpenRoleTemplates = false, guardRef, onGuardStateChange, onProfileSaved, onFeedback,
}: AgentProfilePaneProps) {
  const { L, resolvedLocale } = useI18n();
  const [serverProfile, setServerProfile] = useState<AgentProfile>(() => normalizeAgentProfile(agent.profile));
  const [draft, setDraft] = useState<ProfileFields>(() => pickFields(normalizeAgentProfile(agent.profile)));
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<ProfileConflictState | null>(null);
  const [editingEmpty, setEditingEmpty] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(initialOpenRoleTemplates);
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const onProfileSavedRef = useRef(onProfileSaved);
  onProfileSavedRef.current = onProfileSaved;
  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;
  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  const savedFields = pickFields(serverProfile);
  const pinnedFields = serverProfile.pinnedFields ?? [];
  const version = serverProfile.version ?? 0;
  const isDirty = !fieldsEqual(draft, savedFields);
  const blocked = isDirty || saving || Boolean(conflict);
  const inputsDisabled = saving || Boolean(conflict);

  const history = useVersionHistory(agent.id, async () => {
    const view = await api.getAgentProfileHistory(agent.id);
    return (view.history ?? []).map((snap) => ({
      version: snap.version, savedAt: snap.savedAt, reason: snap.reason,
      preview: formatProfileSnapshotText(snap, resolvedLocale),
    }));
  });

  const applyServerProfile = useCallback((norm: AgentProfile, syncDraft: boolean) => {
    setServerProfile(norm);
    if (syncDraft) setDraft(pickFields(norm));
  }, []);

  const serverSig = JSON.stringify(normalizeAgentProfile(agent.profile));
  const syncedSigRef = useRef(serverSig);
  const boundHostIdRef = useRef(relayClient.getActiveHostId());
  useEffect(() => {
    if (serverSig === syncedSigRef.current || blocked) return;
    syncedSigRef.current = serverSig;
    applyServerProfile(normalizeAgentProfile(agent.profile), true);
  }, [serverSig, agent.profile, blocked, applyServerProfile]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      onGuardStateChange?.({ blocked: false, saving: false, conflict: false });
    };
  }, [onGuardStateChange]);

  useEffect(() => {
    onGuardStateChange?.({ blocked, saving, conflict: Boolean(conflict) });
  }, [onGuardStateChange, blocked, saving, conflict]);

  const runWrite = useCallback(async (
    exec: () => Promise<Agent>,
    notice: string,
    onConflict: (c: ProfileConflictPayload) => ProfileConflictState,
    onAfterOk?: () => void,
    restoringVersion?: number,
  ) => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setSaving(true);
    if (restoringVersion !== undefined) history.setRestoringVersion(restoringVersion);
    onFeedbackRef.current?.({ saving: true, notice: "", error: "" });
    try {
      const updated = await exec();
      const norm = normalizeAgentProfile(updated.profile);
      syncedSigRef.current = JSON.stringify(norm);
      if (mountedRef.current) {
        onAfterOk?.();
        applyServerProfile(norm, true);
        setConflict(null);
        history.refreshIfOpen();
        onFeedbackRef.current?.({ saving: false, notice, error: "" });
      }
      if (relayClient.getActiveHostId() === boundHostIdRef.current) await onProfileSavedRef.current(updated);
      return true;
    } catch (e) {
      const c = parseProfileConflict(e);
      if (mountedRef.current) {
        if (c) { setConflict(onConflict(c)); onFeedbackRef.current?.({ saving: false, notice: "", error: "" }); }
        else onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
      }
      return false;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) { setSaving(false); if (restoringVersion !== undefined) history.setRestoringVersion(null); }
    }
  }, [applyServerProfile, history]);

  const sendPatch = useCallback((patch: AgentProfilePatch, expectedVersion: number, notice: string) => {
    const fallback = formatProfileSnapshotText({
      summary: patch.summary ?? draft.summary, strengths: patch.strengths ?? draft.strengths,
      cautions: patch.cautions ?? draft.cautions, personality: patch.personality ?? draft.personality,
      moments: patch.moments ?? draft.moments,
    }, resolvedLocale);
    return runWrite(
      () => api.updateAgentProfile(agent.id, { ...patch, expectedVersion }, boundHostIdRef.current),
      notice,
      (payload) => ({ kind: "patch", payload, patch, targetText: describeProfilePatchTarget(patch, fallback, resolvedLocale) }),
      patch.clear ? () => { setEditingEmpty(false); setPreviewOpen(false); } : undefined,
    );
  }, [agent.id, draft, resolvedLocale, runWrite]);

  const saveDraft = useCallback(async () => (isDirty ? sendPatch({ ...draft }, version, L("画像已保存", "Profile saved")) : true), [isDirty, draft, sendPatch, version, L]);
  const discardDraft = useCallback(() => {
    setDraft(pickFields(serverProfile));
    setConflict(null);
    onFeedbackRef.current?.({ saving: false, notice: "", error: "" });
  }, [serverProfile]);

  useEffect(() => {
    if (!guardRef) return;
    guardRef.current = { isBlocked: () => blocked, hasConflict: () => Boolean(conflict), isSaving: () => saving, saveDraft, discardDraft };
    return () => { if (guardRef.current) guardRef.current = null; };
  }, [guardRef, blocked, saving, conflict, saveDraft, discardDraft]);

  const handleRestore = (item: HistorySnapshotItem, expectedVersion = version) =>
    runWrite(
      () => api.restoreAgentProfile(agent.id, { snapshotVersion: item.version, expectedVersion }, boundHostIdRef.current),
      L(`已恢复至 v${item.version}`, `Restored v${item.version}`),
      (payload) => ({ kind: "restore", payload, snapshotVersion: item.version, targetText: item.preview }),
      undefined,
      item.version,
    );

  const handleResolveKeepLatest = () => {
    if (!conflict) return;
    if (conflict.payload.currentProfile) {
      const norm = normalizeAgentProfile(conflict.payload.currentProfile);
      syncedSigRef.current = JSON.stringify(norm);
      applyServerProfile(norm, true);
    } else setServerProfile((prev) => ({ ...prev, version: conflict.payload.currentVersion }));
    setConflict(null);
    history.refreshIfOpen();
    onFeedbackRef.current?.({ saving: false, notice: L("已采用最新版本", "Adopted latest version"), error: "" });
  };

  const handleResolveOverwrite = () => {
    if (!conflict) return;
    if (conflict.kind === "restore" && conflict.snapshotVersion !== undefined) {
      void handleRestore({ version: conflict.snapshotVersion, savedAt: "", preview: conflict.targetText }, conflict.payload.currentVersion);
    } else if (conflict.kind === "patch" && conflict.patch) {
      void sendPatch(conflict.patch, conflict.payload.currentVersion, L("已保存你的修改", "Saved your changes"));
    }
  };

  const handleToggleAutoUpdate = () => {
    if (blocked) return;
    const next = !serverProfile.autoUpdate;
    void sendPatch({ autoUpdate: next }, version, next ? L("已开启自动更新", "Auto-update enabled") : L("已锁定，主猫不再覆盖", "Locked — Main Cat won't overwrite"));
  };

  const handleTogglePinField = (field: AgentProfileFieldKey) => {
    if (blocked) return;
    const nextPins = togglePinnedField(pinnedFields, field);
    void sendPatch({ pinnedFields: nextPins }, version, nextPins.includes(field) ? L("已固定此项", "Field pinned") : L("已取消固定", "Field unpinned"));
  };

  const handleClearClick = () => {
    if (blocked) return;
    if (clearTimerRef.current !== null) { window.clearTimeout(clearTimerRef.current); clearTimerRef.current = null; }
    if (!confirmClear) {
      setConfirmClear(true);
      clearTimerRef.current = window.setTimeout(() => setConfirmClear(false), 2600);
      return;
    }
    setConfirmClear(false);
    void sendPatch({ clear: true }, version, L("已清空画像", "Profile cleared"));
  };

  const handleApplyRoleTemplate = async (role: Parameters<typeof buildProfileFromTemplate>[0]) => {
    if (blocked) return;
    setApplyingTemplate(true);
    try { if (await sendPatch(buildProfileFromTemplate(role), version, L(`已套用「${role.label}」模板`, `Applied "${role.label}" template`))) setTemplateOpen(false); }
    finally { setApplyingTemplate(false); }
  };

  return {
    serverProfile, pinnedFields, draft, setDraft, saving, conflict, editingEmpty, setEditingEmpty,
    previewOpen, setPreviewOpen, confirmClear, templateOpen, setTemplateOpen, applyingTemplate,
    mountedRef, onFeedbackRef, summaryInputRef, isDirty, blocked, inputsDisabled, history,
    saveDraft, discardDraft, handleRestore, handleResolveKeepLatest, handleResolveOverwrite,
    handleToggleAutoUpdate, handleTogglePinField, handleClearClick, handleApplyRoleTemplate,
  };
}

export function AgentProfilePane(props: AgentProfilePaneProps) {
  const { agent, agents, companion, onOrganizeNow, onEnableAutoOrganize, onOpenCompanionSettings } = props;
  const { L, resolvedLocale } = useI18n();
  const c = useAgentProfileController(props);
  const guardHint = L("请先保存或放弃当前修改", "Save or discard your current changes first");
  const currentProfile: AgentProfile = { ...c.serverProfile, ...c.draft, pinnedFields: c.pinnedFields };
  const filled = hasAgentProfileContent(currentProfile);
  const showEditor = filled || c.editingEmpty;

  const org = useAgentProfileOrganize({
    agent, companion, filled, mountedRef: c.mountedRef, onFeedbackRef: c.onFeedbackRef, onOrganizeNow, onEnableAutoOrganize,
  });

  const mainAgent = (agents ?? []).find((a) => a.id === companion?.config.mainAgentId) ?? agents?.[0];
  const mainAgentUnavailable = Boolean(mainAgent && !isAgentReady(mainAgent));
  const organizeDisabled = org.organizeDisabled || mainAgentUnavailable;
  const mainCatName = resolveCompanionMainAgentName(agents ?? [], companion?.config.mainAgentId, resolvedLocale);
  const cadenceLabel = formatCompanionCadence(companion?.config.intervalHours, resolvedLocale);
  const lastOrgLabel = formatCompanionLastOrganized(companion?.config.lastOrganizedAt, resolvedLocale);

  return (
    <div className="agent-profile-pane">
      <AgentProfileSyncCard
        autoUpdate={c.serverProfile.autoUpdate} autoUpdateDisabled={c.blocked} autoUpdateDisabledTitle={guardHint}
        companion={companion} mainCatName={mainCatName} mainAgentUnavailable={mainAgentUnavailable}
        cadenceLabel={cadenceLabel} lastOrgLabel={lastOrgLabel} organizing={org.organizing}
        lastOrganizeError={org.lastOrganizeError} lastOrganizeErrorDetail={companion?.config.lastOrganizeErrorDetail}
        globalAutoOrganize={companion ? companion.config.autoOrganize : true}
        lastOrganizeSummary={org.lastOrganizeSummary} organizeDisabled={organizeDisabled}
        enablingAuto={org.enablingAuto} onToggleAutoUpdate={c.handleToggleAutoUpdate}
        onOpenCompanionSettings={onOpenCompanionSettings}
        onOrganizeNow={onOrganizeNow ? () => void org.handleOrganizeNow() : undefined}
        onEnableAutoOrganize={onEnableAutoOrganize ? () => void org.handleEnableAutoOrganize() : undefined}
      />

      {c.isDirty && !c.conflict && (
        <div className="hist-guard-hint" role="status">{guardHint}</div>
      )}

      {c.conflict && (
        <VersionConflictBox
          kind={c.conflict.kind}
          title={L(
            `版本已更新（当前 v${c.conflict.payload.currentVersion}），请先处理冲突`,
            `Version changed (now v${c.conflict.payload.currentVersion}) — resolve conflict`,
          )}
          currentLabel={L(`服务器最新版 v${c.conflict.payload.currentVersion}`, `Server latest v${c.conflict.payload.currentVersion}`)}
          currentText={c.conflict.payload.currentProfile ? formatProfileSnapshotText(c.conflict.payload.currentProfile, resolvedLocale) : ""}
          targetLabel={c.conflict.kind === "restore" ? L(`快照 v${c.conflict.snapshotVersion ?? ""}`, `Snapshot v${c.conflict.snapshotVersion ?? ""}`) : L("我的修改", "My edits")}
          targetText={c.conflict.targetText}
          busy={c.saving}
          onKeepCurrent={c.handleResolveKeepLatest}
          onOverwriteWithSnapshot={c.handleResolveOverwrite}
        />
      )}

      <div className="tpl-profile-bar">
        <button type="button" className="agent-profile-pill" disabled={c.blocked} onClick={() => c.setTemplateOpen((v) => !v)}>
          {c.templateOpen ? L("收起角色模板", "Hide role templates") : L("套用角色模板", "Apply role template")}
        </button>
      </div>

      {c.templateOpen && (
        <div className="tpl-inline-panel">
          <RoleTemplatePicker
            currentProfile={currentProfile}
            submitLabel={L("应用模板", "Apply role")}
            submitting={c.applyingTemplate}
            onApply={c.handleApplyRoleTemplate}
            onCancel={() => c.setTemplateOpen(false)}
          />
        </div>
      )}

      {showEditor && (
        <AgentProfileToolbar
          filled={filled} updatedAt={c.serverProfile.updatedAt ?? ""} resolvedLocale={resolvedLocale}
          autoUpdate={c.serverProfile.autoUpdate} hasOrganize={Boolean(onOrganizeNow)}
          organizeDisabled={organizeDisabled} organizing={org.organizing}
          previewOpen={c.previewOpen} historyOpen={c.history.open} confirmClear={c.confirmClear}
          isDirty={c.isDirty} saving={c.saving} conflictActive={Boolean(c.conflict)}
          onOrganizeNow={() => void org.handleOrganizeNow()}
          onTogglePreview={() => c.setPreviewOpen((v) => !v)}
          onToggleHistory={c.history.toggle}
          onSaveDraft={() => void c.saveDraft()}
          onDiscardDraft={c.discardDraft}
          onClearClick={c.handleClearClick}
        />
      )}

      {c.history.open && (
        <HistoryRestorePanel
          title={L("画像历史快照", "Profile version history")}
          items={c.history.items} loading={c.history.loading} error={c.history.error}
          restoringVersion={c.history.restoringVersion}
          restoreDisabled={c.blocked} restoreDisabledTitle={guardHint}
          onRetry={() => void c.history.load()}
          onClose={() => c.history.setOpen(false)}
          onRestore={(item) => void c.handleRestore(item)}
        />
      )}

      {showEditor ? (
        <AgentProfileEditorCard
          agentId={agent.id}
          summary={c.draft.summary} strengths={c.draft.strengths} cautions={c.draft.cautions}
          personality={c.draft.personality} moments={c.draft.moments}
          pinnedFields={c.pinnedFields} autoUpdate={c.serverProfile.autoUpdate}
          pinDisabled={c.blocked} pinDisabledTitle={guardHint} inputsDisabled={c.inputsDisabled}
          summaryInputRef={c.summaryInputRef}
          onChangeField={(field, value) => c.setDraft((prev) => ({ ...prev, [field]: value }))}
          onTogglePinField={c.handleTogglePinField}
        />
      ) : (
        <AgentProfileEmptyCard
          agent={agent} autoUpdate={c.serverProfile.autoUpdate} hasOrganize={Boolean(onOrganizeNow)}
          organizeDisabled={organizeDisabled} organizing={org.organizing}
          onOrganizeNow={() => void org.handleOrganizeNow()}
          onStartManualEdit={() => { c.setEditingEmpty(true); window.requestAnimationFrame(() => c.summaryInputRef.current?.focus()); }}
        />
      )}

      {c.previewOpen && filled && (
        <div className="inset-group agent-profile-preview-card">
          <div className="agent-profile-preview-label">{L("协作提示词实际注入片段", "Injected collaboration prompt snippet")}</div>
          <pre className="agent-profile-preview-code">{formatAgentProfilePromptPreview(agent, currentProfile, resolvedLocale)}</pre>
        </div>
      )}

      {c.serverProfile.sources.length > 0 && (
        <div className="agent-profile-sources">
          {L(`依据话题：${c.serverProfile.sources.join(" · ")}`, `Based on topics: ${c.serverProfile.sources.join(" · ")}`)}
        </div>
      )}
    </div>
  );
}
