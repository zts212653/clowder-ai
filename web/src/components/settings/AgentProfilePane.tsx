import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type AgentProfile,
  type AgentProfilePatch,
  type CompanionSnapshot,
} from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import {
  formatAgentProfilePromptPreview,
  formatCompanionCadence,
  formatCompanionLastOrganized,
  hasAgentProfileContent,
  normalizeAgentProfile,
  resolveCompanionMainAgentName,
} from "../../lib/agentProfile";
import { buildProfileFromTemplate } from "../../lib/agentTemplates";
import {
  AgentProfileEditorCard,
  AgentProfileEmptyCard,
  AgentProfileSyncCard,
  AgentProfileToolbar,
} from "./AgentProfileParts";
import { RoleTemplatePicker } from "./RoleTemplatePicker";
import "./AgentProfilePane.css";

export { formatAgentProfilePromptPreview, hasAgentProfileContent, normalizeAgentProfile };

const AUTOSAVE_DELAY_MS = 420;

export interface AgentProfileSaveFeedback {
  saving: boolean;
  notice: string;
  error: string;
}

interface AgentProfilePaneProps {
  agent: Agent;
  agents?: Agent[];
  companion?: CompanionSnapshot | null;
  initialOpenRoleTemplates?: boolean;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
  onOrganizeNow?: () => Promise<void> | void;
  onEnableAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
}

type ProfileTextFields = {
  agentId: string;
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
  moments: string;
};

function resizeTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.max(24, el.scrollHeight)}px`;
}

function useAgentProfilePersist({
  agent, onProfileSaved, onFeedback, setAutoUpdate, setSources, setUpdatedAt,
  clearDraftFields,
}: {
  agent: Agent;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
  setAutoUpdate: React.Dispatch<React.SetStateAction<boolean>>;
  setSources: React.Dispatch<React.SetStateAction<string[]>>;
  setUpdatedAt: React.Dispatch<React.SetStateAction<string>>;
  clearDraftFields: () => void;
}) {
  const initial = normalizeAgentProfile(agent.profile);
  const mountedRef = useRef(true);
  const activeAgentIdRef = useRef(agent.id);
  const saveTimerRef = useRef<number | null>(null);
  const savedTextRef = useRef<ProfileTextFields>({
    agentId: agent.id, summary: initial.summary, strengths: initial.strengths,
    cautions: initial.cautions, personality: initial.personality, moments: initial.moments,
  });
  const latestTextRef = useRef<ProfileTextFields>({ ...savedTextRef.current });
  const onProfileSavedRef = useRef(onProfileSaved);
  onProfileSavedRef.current = onProfileSaved;
  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;

  const cancelSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const persistPatch = useCallback(
    async (targetId: string, patch: AgentProfilePatch, successNotice: string) => {
      if (mountedRef.current && activeAgentIdRef.current === targetId) {
        onFeedbackRef.current?.({ saving: true, notice: "", error: "" });
      }
      try {
        const updated = await api.updateAgentProfile(targetId, patch);
        const norm = normalizeAgentProfile(updated.profile);
        if (savedTextRef.current.agentId === targetId) {
          savedTextRef.current = {
            agentId: targetId, summary: norm.summary, strengths: norm.strengths,
            cautions: norm.cautions, personality: norm.personality, moments: norm.moments,
          };
        }
        await onProfileSavedRef.current(updated);
        if (mountedRef.current && activeAgentIdRef.current === targetId) {
          setAutoUpdate(norm.autoUpdate);
          setSources(norm.sources);
          setUpdatedAt(norm.updatedAt ?? "");
          if (patch.clear) {
            clearDraftFields();
            latestTextRef.current = { agentId: targetId, summary: "", strengths: "", cautions: "", personality: "", moments: "" };
          }
          onFeedbackRef.current?.({ saving: false, notice: successNotice, error: "" });
        }
      } catch (e) {
        if (mountedRef.current && activeAgentIdRef.current === targetId) {
          onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
        }
      }
    },
    [clearDraftFields, setAutoUpdate, setSources, setUpdatedAt],
  );

  const flushTextChanges = useCallback(() => {
    cancelSaveTimer();
    const cur = latestTextRef.current;
    const saved = savedTextRef.current;
    if (cur.agentId !== saved.agentId) return;
    if (
      cur.summary === saved.summary && cur.strengths === saved.strengths &&
      cur.cautions === saved.cautions && cur.personality === saved.personality &&
      cur.moments === saved.moments
    ) return;
    const patch: AgentProfilePatch = {
      summary: cur.summary, strengths: cur.strengths, cautions: cur.cautions,
      personality: cur.personality, moments: cur.moments,
    };
    savedTextRef.current = { ...cur };
    void persistPatch(cur.agentId, patch, tr("画像已保存", "Profile saved"));
  }, [cancelSaveTimer, persistPatch]);

  return {
    mountedRef, activeAgentIdRef, saveTimerRef, savedTextRef, latestTextRef,
    onFeedbackRef, cancelSaveTimer, persistPatch, flushTextChanges,
  };
}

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
      if (mountedRef.current) {
        onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      if (mountedRef.current) setTriggeringOrganize(false);
    }
  };

  const handleEnableAutoOrganize = async () => {
    if (!onEnableAutoOrganize || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await onEnableAutoOrganize();
      if (mountedRef.current) {
        onFeedbackRef.current?.({ saving: false, notice: L("已开启主猫自动整理", "Auto-organize enabled"), error: "" });
      }
    } catch (e) {
      if (mountedRef.current) {
        onFeedbackRef.current?.({ saving: false, notice: "", error: e instanceof Error ? e.message : String(e) });
      }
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
    if (!filled && pending.agentId === agent.id) {
      onFeedbackRef.current?.({
        saving: false,
        notice: L(`整理完成，暂无 ${agent.displayName} 的协作实证`, `Organize finished — no evidence for ${agent.displayName} yet`),
        error: "",
      });
      return;
    }
    onFeedbackRef.current?.({ saving: false, notice: L("整理完成", "Organize finished"), error: "" });
  }, [organizing, lastOrganizedAt, lastOrganizeError, lastOrganizeSummary, filled, agent.id, agent.displayName, L, onFeedbackRef]);

  return {
    organizing, enablingAuto, organizeDisabled: organizing || triggeringOrganize,
    lastOrganizeSummary, lastOrganizeError, handleOrganizeNow, handleEnableAutoOrganize,
  };
}

interface AgentProfileSyncEffectsParams {
  agent: Agent;
  persist: ReturnType<typeof useAgentProfilePersist>;
  clearTimerRef: React.RefObject<number | null>;
  applyNormalized: (norm: ReturnType<typeof normalizeAgentProfile>) => void;
  resetViewFlags: () => void;
}

function useAgentProfileSyncEffects({
  agent, persist, clearTimerRef, applyNormalized, resetViewFlags,
}: AgentProfileSyncEffectsParams) {
  const serverSig = JSON.stringify(normalizeAgentProfile(agent.profile));
  const syncedSigRef = useRef(`${agent.id}|${serverSig}`);

  useEffect(() => {
    const switching = persist.activeAgentIdRef.current !== agent.id;
    if (switching) {
      persist.flushTextChanges();
      persist.activeAgentIdRef.current = agent.id;
      resetViewFlags();
    }
    const nextSig = `${agent.id}|${serverSig}`;
    if (!switching && nextSig === syncedSigRef.current) return;
    syncedSigRef.current = nextSig;
    const norm = normalizeAgentProfile(agent.profile);
    persist.savedTextRef.current = {
      agentId: agent.id, summary: norm.summary, strengths: norm.strengths,
      cautions: norm.cautions, personality: norm.personality, moments: norm.moments,
    };
    persist.latestTextRef.current = { ...persist.savedTextRef.current };
    applyNormalized(norm);
  }, [agent.id, agent.profile, serverSig, persist.flushTextChanges, persist.activeAgentIdRef, persist.savedTextRef, persist.latestTextRef, applyNormalized, resetViewFlags]);

  useEffect(() => {
    persist.mountedRef.current = true;
    return () => {
      persist.flushTextChanges();
      persist.mountedRef.current = false;
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    };
  }, [persist.flushTextChanges, persist.mountedRef, clearTimerRef]);
}

function useAgentProfileDraftHandlers({
  agentId, summary, strengths, cautions, personality, moments, autoUpdate, confirmClear,
  setSummary, setStrengths, setCautions, setPersonality, setMoments, setAutoUpdate, setConfirmClear,
  isComposingRef, clearTimerRef, persist,
}: {
  agentId: string;
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
  moments: string;
  autoUpdate: boolean;
  confirmClear: boolean;
  setSummary: (v: string) => void;
  setStrengths: (v: string) => void;
  setCautions: (v: string) => void;
  setPersonality: (v: string) => void;
  setMoments: (v: string) => void;
  setAutoUpdate: (v: boolean) => void;
  setConfirmClear: (v: boolean) => void;
  isComposingRef: React.RefObject<boolean>;
  clearTimerRef: React.RefObject<number | null>;
  persist: ReturnType<typeof useAgentProfilePersist>;
}) {
  const { L } = useI18n();
  const handleFieldChange = (field: "summary" | "strengths" | "cautions" | "personality" | "moments", value: string) => {
    const next = { agentId, summary, strengths, cautions, personality, moments, [field]: value };
    if (field === "summary") setSummary(value);
    else if (field === "strengths") setStrengths(value);
    else if (field === "cautions") setCautions(value);
    else if (field === "personality") setPersonality(value);
    else setMoments(value);
    persist.latestTextRef.current = next;
    persist.cancelSaveTimer();
    if (isComposingRef.current) return;
    persist.saveTimerRef.current = window.setTimeout(() => {
      persist.saveTimerRef.current = null;
      persist.flushTextChanges();
    }, AUTOSAVE_DELAY_MS);
  };

  const handleToggleAutoUpdate = () => {
    persist.flushTextChanges();
    const next = !autoUpdate;
    setAutoUpdate(next);
    void persist.persistPatch(
      agentId, { autoUpdate: next },
      next ? L("已开启自动更新", "Auto-update enabled") : L("已锁定，主猫不再覆盖", "Locked — Main Cat won't overwrite"),
    );
  };

  const handleClearClick = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => setConfirmClear(false), 2600);
      return;
    }
    if (clearTimerRef.current !== null) { window.clearTimeout(clearTimerRef.current); clearTimerRef.current = null; }
    setConfirmClear(false);
    persist.cancelSaveTimer();
    void persist.persistPatch(agentId, { clear: true }, L("已清空画像", "Profile cleared"));
  };

  return { handleFieldChange, handleToggleAutoUpdate, handleClearClick };
}

function useAgentProfileDraft({
  agent, initialOpenRoleTemplates = false, onProfileSaved, onFeedback,
}: {
  agent: Agent;
  initialOpenRoleTemplates?: boolean;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
}) {
  const initial = normalizeAgentProfile(agent.profile);
  const [summary, setSummary] = useState(initial.summary);
  const [strengths, setStrengths] = useState(initial.strengths);
  const [cautions, setCautions] = useState(initial.cautions);
  const [personality, setPersonality] = useState(initial.personality);
  const [moments, setMoments] = useState(initial.moments);
  const [autoUpdate, setAutoUpdate] = useState(initial.autoUpdate);
  const [sources, setSources] = useState<string[]>(initial.sources);
  const [updatedAt, setUpdatedAt] = useState(initial.updatedAt ?? "");
  const [editingEmpty, setEditingEmpty] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(initialOpenRoleTemplates);
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const strengthsRef = useRef<HTMLTextAreaElement | null>(null);
  const cautionsRef = useRef<HTMLTextAreaElement | null>(null);
  const personalityRef = useRef<HTMLTextAreaElement | null>(null);
  const momentsRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const clearTimerRef = useRef<number | null>(null);

  const clearDraftFields = useCallback(() => {
    setSummary(""); setStrengths(""); setCautions(""); setPersonality(""); setMoments("");
    setEditingEmpty(false); setPreviewOpen(false);
  }, []);

  const applyNormalized = useCallback((norm: ReturnType<typeof normalizeAgentProfile>) => {
    setSummary(norm.summary); setStrengths(norm.strengths); setCautions(norm.cautions);
    setPersonality(norm.personality); setMoments(norm.moments);
    setAutoUpdate(norm.autoUpdate); setSources(norm.sources); setUpdatedAt(norm.updatedAt ?? "");
  }, []);

  const resetViewFlags = useCallback(() => {
    setEditingEmpty(false); setPreviewOpen(false); setConfirmClear(false); setTemplateOpen(false);
  }, []);

  const persist = useAgentProfilePersist({
    agent, onProfileSaved, onFeedback, setAutoUpdate, setSources, setUpdatedAt, clearDraftFields,
  });

  useAgentProfileSyncEffects({ agent, persist, clearTimerRef, applyNormalized, resetViewFlags });

  useLayoutEffect(() => {
    resizeTextarea(strengthsRef.current);
    resizeTextarea(cautionsRef.current);
    resizeTextarea(personalityRef.current);
    resizeTextarea(momentsRef.current);
  }, [strengths, cautions, personality, moments, editingEmpty, agent.id]);

  const handlers = useAgentProfileDraftHandlers({
    agentId: agent.id, summary, strengths, cautions, personality, moments, autoUpdate, confirmClear,
    setSummary, setStrengths, setCautions, setPersonality, setMoments, setAutoUpdate, setConfirmClear,
    isComposingRef, clearTimerRef, persist,
  });

  return {
    summary, strengths, cautions, personality, moments, autoUpdate, sources, updatedAt,
    editingEmpty, setEditingEmpty, previewOpen, setPreviewOpen, confirmClear,
    templateOpen, setTemplateOpen, applyingTemplate, setApplyingTemplate,
    summaryInputRef, strengthsRef, cautionsRef, personalityRef, momentsRef, isComposingRef,
    persist, ...handlers,
  };
}

export function AgentProfilePane({
  agent, agents, companion, initialOpenRoleTemplates, onProfileSaved, onFeedback,
  onOrganizeNow, onEnableAutoOrganize, onOpenCompanionSettings,
}: AgentProfilePaneProps) {
  const { L, resolvedLocale } = useI18n();
  const d = useAgentProfileDraft({ agent, initialOpenRoleTemplates, onProfileSaved, onFeedback });
  const currentProfile: AgentProfile = {
    summary: d.summary, strengths: d.strengths, cautions: d.cautions,
    personality: d.personality, moments: d.moments,
    autoUpdate: d.autoUpdate, sources: d.sources, updatedAt: d.updatedAt,
  };
  const filled = hasAgentProfileContent(currentProfile);
  const showEditor = filled || d.editingEmpty;

  const org = useAgentProfileOrganize({
    agent, companion, filled, mountedRef: d.persist.mountedRef,
    onFeedbackRef: d.persist.onFeedbackRef, onOrganizeNow, onEnableAutoOrganize,
  });

  const mainAgent = (agents ?? []).find((a) => a.id === companion?.config.mainAgentId) ?? agents?.[0];
  const mainAgentUnavailable = Boolean(mainAgent && !isAgentReady(mainAgent));
  const organizeDisabled = org.organizeDisabled || mainAgentUnavailable;
  const mainCatName = resolveCompanionMainAgentName(agents ?? [], companion?.config.mainAgentId, resolvedLocale);
  const cadenceLabel = formatCompanionCadence(companion?.config.intervalHours, resolvedLocale);
  const lastOrgLabel = formatCompanionLastOrganized(companion?.config.lastOrganizedAt, resolvedLocale);

  const handleApplyRoleTemplate = async (role: Parameters<typeof buildProfileFromTemplate>[0]) => {
    d.persist.flushTextChanges();
    d.setApplyingTemplate(true);
    try {
      const fields = buildProfileFromTemplate(role);
      await d.persist.persistPatch(
        agent.id,
        fields,
        L(`已套用「${role.label}」模板`, `Applied "${role.label}" template`),
      );
      d.setTemplateOpen(false);
    } finally {
      d.setApplyingTemplate(false);
    }
  };

  return (
    <div className="agent-profile-pane">
      <AgentProfileSyncCard
        autoUpdate={d.autoUpdate} companion={companion} mainCatName={mainCatName}
        mainAgentUnavailable={mainAgentUnavailable}
        cadenceLabel={cadenceLabel} lastOrgLabel={lastOrgLabel} organizing={org.organizing}
        lastOrganizeError={org.lastOrganizeError}
        lastOrganizeErrorDetail={companion?.config.lastOrganizeErrorDetail}
        globalAutoOrganize={companion ? companion.config.autoOrganize : true}
        lastOrganizeSummary={org.lastOrganizeSummary} organizeDisabled={organizeDisabled}
        enablingAuto={org.enablingAuto} onToggleAutoUpdate={d.handleToggleAutoUpdate}
        onOpenCompanionSettings={onOpenCompanionSettings}
        onOrganizeNow={onOrganizeNow ? () => void org.handleOrganizeNow() : undefined}
        onEnableAutoOrganize={onEnableAutoOrganize ? () => void org.handleEnableAutoOrganize() : undefined}
      />

      <div className="tpl-profile-bar">
        <button
          type="button"
          className="agent-profile-pill"
          onClick={() => d.setTemplateOpen((v) => !v)}
        >
          {d.templateOpen
            ? L("收起角色模板", "Hide role templates")
            : L("套用角色模板", "Apply role template")}
        </button>
      </div>

      {d.templateOpen && (
        <div className="tpl-inline-panel">
          <RoleTemplatePicker
            currentProfile={currentProfile}
            submitLabel={L("应用模板", "Apply role")}
            submitting={d.applyingTemplate}
            onApply={handleApplyRoleTemplate}
            onCancel={() => d.setTemplateOpen(false)}
          />
        </div>
      )}

      {showEditor && (
        <AgentProfileToolbar
          filled={filled} updatedAt={d.updatedAt} resolvedLocale={resolvedLocale} autoUpdate={d.autoUpdate}
          hasOrganize={Boolean(onOrganizeNow)} organizeDisabled={organizeDisabled} organizing={org.organizing}
          previewOpen={d.previewOpen} confirmClear={d.confirmClear}
          onOrganizeNow={() => void org.handleOrganizeNow()}
          onTogglePreview={() => d.setPreviewOpen((v) => !v)}
          onClearClick={d.handleClearClick}
        />
      )}

      {showEditor ? (
        <AgentProfileEditorCard
          agentId={agent.id} summary={d.summary} strengths={d.strengths} cautions={d.cautions}
          personality={d.personality} moments={d.moments} summaryInputRef={d.summaryInputRef}
          strengthsRef={d.strengthsRef} cautionsRef={d.cautionsRef} personalityRef={d.personalityRef}
          momentsRef={d.momentsRef} isComposingRef={d.isComposingRef}
          onChangeField={d.handleFieldChange} onFlush={d.persist.flushTextChanges}
        />
      ) : (
        <AgentProfileEmptyCard
          agent={agent} autoUpdate={d.autoUpdate} hasOrganize={Boolean(onOrganizeNow)}
          organizeDisabled={organizeDisabled} organizing={org.organizing}
          onOrganizeNow={() => void org.handleOrganizeNow()}
          onStartManualEdit={() => { d.setEditingEmpty(true); window.requestAnimationFrame(() => d.summaryInputRef.current?.focus()); }}
        />
      )}

      {d.previewOpen && filled && (
        <div className="inset-group agent-profile-preview-card">
          <div className="agent-profile-preview-label">{L("协作提示词实际注入片段", "Injected collaboration prompt snippet")}</div>
          <pre className="agent-profile-preview-code">{formatAgentProfilePromptPreview(agent, currentProfile)}</pre>
        </div>
      )}

      {d.sources.length > 0 && (
        <div className="agent-profile-sources">
          {L(`依据话题：${d.sources.join(" · ")}`, `Based on topics: ${d.sources.join(" · ")}`)}
        </div>
      )}
    </div>
  );
}
