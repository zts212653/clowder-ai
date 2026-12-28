import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type CatCafePreset,
  type DetectedHarness,
  type UIStyle,
} from "../../lib/api";
import type { AvatarGroupId } from "../../lib/avatarCatalog";
import {
  buildMemberSyncSignature,
  buildMemberUpdatePayload,
  hasMemberChanges,
  pickUniqueMemberName,
  resolveMemberDeleteError,
  resolvePostDeleteSelectedId,
  shouldRollbackFailedMemberDraft,
  type MemberDeleteErrorState,
} from "../../lib/memberDraft";
import { resizeImageToAvatarDataURL } from "../../lib/humanAvatar";
import { relayClient } from "../../lib/relayClient";
import { findCatCafePreset } from "../../lib/uiStyle";
import { getHarnessInfo } from "../../ui/AgentAvatar";
import type { AgentProfileSaveFeedback } from "./AgentProfilePane";
import { useMemberDragReorder } from "./useMemberDragReorder";

export type MemberPopover = "none" | "add" | "avatar" | "harness" | "account" | "model";

const MEMBER_AUTOSAVE_DEBOUNCE_MS = 450;
const MEMBER_SAVED_NOTICE_MS = 1800;

export interface UseMembersDraftOptions {
  agents: Agent[];
  harnesses: DetectedHarness[];
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  initialMemberId?: string;
  initialMemberDetailTab?: "config" | "profile";
  onAgentsChanged: (nextAgents?: Agent[]) => Promise<void> | void;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  L: (zh: string, en: string) => string;
}

interface MemberPersistenceRefs {
  mountedRef: React.RefObject<boolean>;
  boundHostIdRef: React.RefObject<string>;
  draftRef: React.RefObject<{ draft: Agent | null; aliasesText: string }>;
  activeAgentIdRef: React.RefObject<string>;
  syncedAgentSigRef: React.RefObject<string>;
  uiStyleRef: React.RefObject<UIStyle>;
  savedAgentByIdRef: React.RefObject<Map<string, Agent>>;
  saveTimerRef: React.RefObject<number | null>;
  noticeTimerRef: React.RefObject<number | null>;
  savingAgentIdsRef: React.RefObject<Set<string>>;
  deletingAgentIdRef: React.RefObject<string | null>;
  queuedSaveRef: React.RefObject<Map<string, { draft: Agent; aliasesText: string; hostId: string }>>;
  deletedAgentIdsRef: React.RefObject<Set<string>>;
  isComposingRef: React.RefObject<boolean>;
  onAgentsChangedRef: React.RefObject<(nextAgents?: Agent[]) => Promise<void> | void>;
}

function useMemberTimers(
  refs: MemberPersistenceRefs,
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>,
) {
  const clearMemberSaveTimer = useCallback(() => {
    if (refs.saveTimerRef.current !== null) {
      window.clearTimeout(refs.saveTimerRef.current);
      refs.saveTimerRef.current = null;
    }
  }, [refs.saveTimerRef]);

  const clearMemberNoticeTimer = useCallback(() => {
    if (refs.noticeTimerRef.current !== null) {
      window.clearTimeout(refs.noticeTimerRef.current);
      refs.noticeTimerRef.current = null;
    }
  }, [refs.noticeTimerRef]);

  const showTransientNotice = useCallback(
    (msg: string) => {
      setMemberNotice(msg);
      clearMemberNoticeTimer();
      refs.noticeTimerRef.current = window.setTimeout(() => {
        refs.noticeTimerRef.current = null;
        if (refs.mountedRef.current) setMemberNotice((cur) => (cur === msg ? "" : cur));
      }, MEMBER_SAVED_NOTICE_MS);
    },
    [clearMemberNoticeTimer, refs.mountedRef, refs.noticeTimerRef, setMemberNotice],
  );

  return { clearMemberSaveTimer, clearMemberNoticeTimer, showTransientNotice };
}

interface MemberAutosaveParams {
  refs: MemberPersistenceRefs;
  setDraft: React.Dispatch<React.SetStateAction<Agent | null>>;
  setAliasesText: React.Dispatch<React.SetStateAction<string>>;
  setOpenPop: React.Dispatch<React.SetStateAction<MemberPopover>>;
  setSavingMember: React.Dispatch<React.SetStateAction<boolean>>;
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>;
  setMemberErr: React.Dispatch<React.SetStateAction<string>>;
  L: (zh: string, en: string) => string;
}

function usePersistMember(
  refs: MemberPersistenceRefs,
  clearMemberNoticeTimer: () => void,
  showTransientNotice: (msg: string) => void,
  setDraft: React.Dispatch<React.SetStateAction<Agent | null>>,
  setAliasesText: React.Dispatch<React.SetStateAction<string>>,
  setOpenPop: React.Dispatch<React.SetStateAction<MemberPopover>>,
  setSavingMember: React.Dispatch<React.SetStateAction<boolean>>,
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>,
  setMemberErr: React.Dispatch<React.SetStateAction<string>>,
  L: (zh: string, en: string) => string,
) {
  const persistMember = useCallback(
    async (targetDraft: Agent, targetAliasesText: string, explicitHostId?: string) => {
      const agentId = targetDraft.id;
      const targetHostId = explicitHostId ?? refs.boundHostIdRef.current;
      if (refs.deletedAgentIdsRef.current.has(agentId)) return;

      const saved = refs.savedAgentByIdRef.current.get(agentId);
      const parsed = buildMemberUpdatePayload(
        targetDraft, targetAliasesText, saved, Array.from(refs.savedAgentByIdRef.current.values()),
      );
      if (!parsed.ok) {
        if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId) {
          clearMemberNoticeTimer(); setMemberNotice(""); setMemberErr(parsed.error);
        }
        return;
      }
      if (saved && !hasMemberChanges(parsed.payload, saved)) {
        if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId) setMemberErr("");
        return;
      }
      if (refs.savingAgentIdsRef.current.has(agentId)) {
        refs.queuedSaveRef.current.set(agentId, { draft: targetDraft, aliasesText: targetAliasesText, hostId: targetHostId });
        return;
      }

      refs.savingAgentIdsRef.current.add(agentId);
      if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId) {
        clearMemberNoticeTimer(); setSavingMember(true); setMemberErr(""); setMemberNotice("");
      }
      try {
        const updated = await api.updateAgent(agentId, parsed.payload, targetHostId);
        refs.savedAgentByIdRef.current.set(updated.id, updated);
        if (
          refs.mountedRef.current &&
          refs.activeAgentIdRef.current === agentId &&
          !refs.queuedSaveRef.current.has(agentId) &&
          refs.saveTimerRef.current === null &&
          refs.draftRef.current.draft === targetDraft
        ) {
          const syncedDraft: Agent = { ...updated, reasoningEffort: updated.reasoningEffort ?? "" };
          const syncedAliases = updated.aliases.join(", ");
          refs.draftRef.current = { draft: syncedDraft, aliasesText: syncedAliases };
          refs.syncedAgentSigRef.current = buildMemberSyncSignature(updated, refs.uiStyleRef.current);
          setDraft(syncedDraft);
          setAliasesText(syncedAliases);
        }
        if (relayClient.getActiveHostId() === targetHostId) {
          await refs.onAgentsChangedRef.current();
        }
        if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId && !refs.queuedSaveRef.current.has(agentId)) {
          showTransientNotice(L("已自动保存", "Auto-saved"));
        }
      } catch (e) {
        if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId) {
          setOpenPop((current) => (current === "model" ? "none" : current));
          const latestSaved = refs.savedAgentByIdRef.current.get(agentId) ?? saved;
          if (
            latestSaved &&
            !refs.queuedSaveRef.current.has(agentId) &&
            refs.saveTimerRef.current === null &&
            refs.draftRef.current.draft === targetDraft &&
            shouldRollbackFailedMemberDraft(targetDraft, targetAliasesText, latestSaved)
          ) {
            const revertedDraft: Agent = { ...latestSaved, reasoningEffort: latestSaved.reasoningEffort ?? "" };
            const revertedAliases = latestSaved.aliases.join(", ");
            refs.draftRef.current = { draft: revertedDraft, aliasesText: revertedAliases };
            refs.syncedAgentSigRef.current = buildMemberSyncSignature(latestSaved, refs.uiStyleRef.current);
            setDraft(revertedDraft);
            setAliasesText(revertedAliases);
          }
          setMemberErr(e instanceof Error ? e.message : String(e));
        }
      } finally {
        refs.savingAgentIdsRef.current.delete(agentId);
        const queued = refs.queuedSaveRef.current.get(agentId);
        if (queued && !refs.deletedAgentIdsRef.current.has(agentId)) {
          refs.queuedSaveRef.current.delete(agentId);
          void persistMember(queued.draft, queued.aliasesText, queued.hostId);
        } else if (refs.mountedRef.current && refs.activeAgentIdRef.current === agentId) {
          setSavingMember(false);
        }
      }
    },
    [clearMemberNoticeTimer, L, refs, setAliasesText, setDraft, setMemberErr, setMemberNotice, setOpenPop, setSavingMember, showTransientNotice],
  );
  return persistMember;
}

function useMemberAutosave({
  refs, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
}: MemberAutosaveParams) {
  const { clearMemberSaveTimer, clearMemberNoticeTimer, showTransientNotice } = useMemberTimers(refs, setMemberNotice);
  const persistMember = usePersistMember(
    refs, clearMemberNoticeTimer, showTransientNotice, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
  );

  const flushPendingMemberSave = useCallback(() => {
    const hadPendingTimer = refs.saveTimerRef.current !== null;
    clearMemberSaveTimer();
    const latest = refs.draftRef.current;
    if (!latest.draft) return;
    if (hadPendingTimer) { void persistMember(latest.draft, latest.aliasesText); return; }
    const saved = refs.savedAgentByIdRef.current.get(latest.draft.id);
    const parsed = buildMemberUpdatePayload(
      latest.draft, latest.aliasesText, saved, Array.from(refs.savedAgentByIdRef.current.values()),
    );
    if (parsed.ok && (!saved || hasMemberChanges(parsed.payload, saved))) {
      void persistMember(latest.draft, latest.aliasesText);
    }
  }, [clearMemberSaveTimer, persistMember, refs.draftRef, refs.saveTimerRef, refs.savedAgentByIdRef]);

  const scheduleMemberSave = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      clearMemberSaveTimer();
      if (immediate) { void persistMember(nextDraft, nextAliasesText); return; }
      if (refs.isComposingRef.current) return;
      refs.saveTimerRef.current = window.setTimeout(() => {
        refs.saveTimerRef.current = null;
        const latest = refs.draftRef.current;
        if (latest.draft && latest.draft.id === nextDraft.id) {
          void persistMember(latest.draft, latest.aliasesText);
        }
      }, MEMBER_AUTOSAVE_DEBOUNCE_MS);
    },
    [clearMemberSaveTimer, persistMember, refs.draftRef, refs.isComposingRef, refs.saveTimerRef],
  );

  const updateMemberDraft = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      refs.draftRef.current = { draft: nextDraft, aliasesText: nextAliasesText };
      setDraft(nextDraft); setAliasesText(nextAliasesText);
      scheduleMemberSave(nextDraft, nextAliasesText, immediate);
    },
    [refs.draftRef, scheduleMemberSave, setAliasesText, setDraft],
  );

  const handleProfileFeedback = useCallback((fb: AgentProfileSaveFeedback) => {
    setSavingMember(fb.saving); setMemberErr(fb.error);
    if (fb.notice) showTransientNotice(fb.notice);
    else if (fb.saving || fb.error) setMemberNotice("");
  }, [setMemberErr, setMemberNotice, setSavingMember, showTransientNotice]);

  const handleProfileSaved = useCallback(async (updated: Agent) => {
    refs.savedAgentByIdRef.current.set(updated.id, updated);
    await refs.onAgentsChangedRef.current();
  }, [refs.onAgentsChangedRef, refs.savedAgentByIdRef]);

  return {
    clearMemberSaveTimer, clearMemberNoticeTimer, showTransientNotice,
    flushPendingMemberSave, updateMemberDraft, handleProfileFeedback, handleProfileSaved,
  };
}

interface MemberCrudParams {
  agents: Agent[];
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  selectedId: string;
  setSelectedId: React.Dispatch<React.SetStateAction<string>>;
  draft: Agent | null;
  setDraft: React.Dispatch<React.SetStateAction<Agent | null>>;
  setAliasesText: React.Dispatch<React.SetStateAction<string>>;
  setOpenPop: React.Dispatch<React.SetStateAction<MemberPopover>>;
  setMemberErr: React.Dispatch<React.SetStateAction<string>>;
  setDeletingMemberId: React.Dispatch<React.SetStateAction<string>>;
  setDeleteMemberErr: React.Dispatch<React.SetStateAction<MemberDeleteErrorState | null>>;
  refs: MemberPersistenceRefs;
  clearMemberSaveTimer: () => void;
  showTransientNotice: (msg: string) => void;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  L: (zh: string, en: string) => string;
}

function formatSyncDetectedMessage(
  res: Awaited<ReturnType<typeof api.syncDetectedAgents>>,
  L: (zh: string, en: string) => string,
): string {
  const skippedCount = res.skippedUnauthenticated?.length ?? 0;
  if (res.created.length > 0) {
    return skippedCount > 0
      ? L(`已预置 ${res.created.length} 位成员（跳过 ${skippedCount} 个未登录/缺凭证 CLI）`, `Added ${res.created.length} members (skipped ${skippedCount} unauthenticated CLI(s))`)
      : L(`已预置 ${res.created.length} 位成员`, `Added ${res.created.length} members`);
  }
  if (res.installedAdapters.length === 0) return L("暂未检测到已安装的本机 AI CLI", "No installed local AI CLIs detected");
  if (skippedCount > 0) {
    return L(`跳过 ${skippedCount} 个待登录或缺少凭证的 CLI，请先完成登录或账号配置`, `Skipped ${skippedCount} CLI(s) awaiting sign-in or credentials. Complete setup first.`);
  }
  return L("本机已就绪 CLI 均已在团队中", "All ready local CLIs are already in your team");
}

function useMemberCrudActions({
  agents, presets, uiStyle, selectedId, setSelectedId, draft, setDraft, setAliasesText,
  setOpenPop, setMemberErr, setDeletingMemberId, setDeleteMemberErr, refs, clearMemberSaveTimer, showTransientNotice,
  updateMemberDraft, loadHarnesses, L,
}: MemberCrudParams) {
  const [syncingDetected, setSyncingDetected] = useState(false);
  const [scanFeedback, setScanFeedback] = useState("");

  const handleSyncDetected = async (adapters?: string[]) => {
    if (syncingDetected) return;
    setMemberErr(""); setScanFeedback(""); setSyncingDetected(true);
    try {
      const res = await api.syncDetectedAgents(adapters);
      await refs.onAgentsChangedRef.current();
      if (res.created.length > 0 && (!selectedId || agents.length === 0)) setSelectedId(res.created[0].id);
      setScanFeedback(formatSyncDetectedMessage(res, L));
      void loadHarnesses(true);
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
    finally { setSyncingDetected(false); }
  };

  const handleResetDefaultName = async () => {
    if (!draft) return;
    const targetHostId = refs.boundHostIdRef.current;
    setMemberErr(""); clearMemberSaveTimer();
    try {
      const updated = await api.updateAgent(draft.id, { resetDefaultName: true }, targetHostId);
      refs.savedAgentByIdRef.current.set(updated.id, updated);
      const nextDraft: Agent = { ...updated, reasoningEffort: updated.reasoningEffort ?? "" };
      const nextAliases = updated.aliases.join(", ");
      refs.draftRef.current = { draft: nextDraft, aliasesText: nextAliases };
      refs.syncedAgentSigRef.current = buildMemberSyncSignature(updated, refs.uiStyleRef.current);
      setDraft(nextDraft);
      setAliasesText(nextAliases);
      if (relayClient.getActiveHostId() === targetHostId) {
        await refs.onAgentsChangedRef.current();
      }
      showTransientNotice(L("已恢复风格默认名", "Restored default style name"));
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleAddFromHarness = async (h: DetectedHarness) => {
    setMemberErr(""); setOpenPop("none");
    const count = agents.filter((a) => a.adapter === h.id).length;
    const preset = findCatCafePreset(presets, h.id);
    const baseName = uiStyle === "catcafe" && preset
      ? preset.nickname
      : (preset?.minimalName || h.label.split(" ")[0]);
    const picked = pickUniqueMemberName(baseName, agents);
    try {
      const created = await api.createAgent({
        name: picked.name, displayName: picked.displayName, customName: count > 0 || !picked.usedBase,
        avatar: "", color: h.color || getHarnessInfo(h.id).color, adapter: h.id,
        model: "", reasoningEffort: "", aliases: [], available: true,
      });
      await refs.onAgentsChangedRef.current();
      setSelectedId(created.id);
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleUploadAvatar = async (file: File) => {
    if (!draft) return;
    setMemberErr("");
    try {
      const url = await resizeImageToAvatarDataURL(file);
      const latest = refs.draftRef.current;
      const base = latest.draft && latest.draft.id === draft.id ? latest.draft : draft;
      updateMemberDraft({ ...base, avatar: url }, latest.aliasesText, true);
      setOpenPop("none");
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleDeleteMember = async (targetIdOverride?: string) => {
    const targetId = targetIdOverride ?? draft?.id ?? "";
    if (!targetId || refs.deletingAgentIdRef.current !== null) return false;
    refs.deletingAgentIdRef.current = targetId;
    setDeletingMemberId(targetId);
    setDeleteMemberErr((cur) => (cur?.agentId === targetId ? null : cur));
    clearMemberSaveTimer();
    refs.deletedAgentIdsRef.current.add(targetId);
    refs.queuedSaveRef.current.delete(targetId);
    try {
      const remaining = agents.filter((a) => a.id !== targetId);
      await api.deleteAgent(targetId);
      await refs.onAgentsChangedRef.current();
      const nextSelected = resolvePostDeleteSelectedId(
        refs.activeAgentIdRef.current,
        targetId,
        remaining,
      );
      if (refs.mountedRef.current && nextSelected !== null) {
        setSelectedId(nextSelected);
      }
      return true;
    } catch (e) {
      refs.deletedAgentIdsRef.current.delete(targetId);
      if (refs.mountedRef.current) {
        setDeleteMemberErr({
          agentId: targetId,
          message: e instanceof Error ? e.message : String(e),
        });
      }
      return false;
    } finally {
      if (refs.deletingAgentIdRef.current === targetId) {
        refs.deletingAgentIdRef.current = null;
      }
      if (refs.mountedRef.current) {
        setDeletingMemberId((cur) => (cur === targetId ? "" : cur));
      }
    }
  };

  return {
    syncingDetected, scanFeedback,
    handleSyncDetected, handleResetDefaultName, handleAddFromHarness, handleUploadAvatar, handleDeleteMember,
  };
}

function useMemberDraftSyncEffects(params: {
  agents: Agent[];
  selectedId: string;
  setSelectedId: React.Dispatch<React.SetStateAction<string>>;
  selectedAgent: Agent | null;
  uiStyle: UIStyle;
  refs: MemberPersistenceRefs;
  syncedAgentSigRef: React.RefObject<string>;
  flushPendingMemberSave: () => void;
  clearMemberNoticeTimer: () => void;
  setDraft: React.Dispatch<React.SetStateAction<Agent | null>>;
  setAliasesText: React.Dispatch<React.SetStateAction<string>>;
  setOpenPop: React.Dispatch<React.SetStateAction<MemberPopover>>;
  setSavingMember: React.Dispatch<React.SetStateAction<boolean>>;
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>;
  setMemberErr: React.Dispatch<React.SetStateAction<string>>;
}) {
  const {
    agents, selectedId, setSelectedId, selectedAgent, uiStyle, refs, syncedAgentSigRef,
    flushPendingMemberSave, clearMemberNoticeTimer, setDraft, setAliasesText, setOpenPop,
    setSavingMember, setMemberNotice, setMemberErr,
  } = params;

  useEffect(() => {
    refs.mountedRef.current = true;
    return () => {
      flushPendingMemberSave();
      refs.mountedRef.current = false;
      clearMemberNoticeTimer();
    };
  }, [clearMemberNoticeTimer, flushPendingMemberSave, refs.mountedRef]);

  useEffect(() => {
    const next = new Map<string, Agent>();
    for (const a of agents) next.set(a.id, a);
    refs.savedAgentByIdRef.current = next;
  }, [agents, refs.savedAgentByIdRef]);

  useEffect(() => {
    if (agents.length === 0) { setSelectedId(""); return; }
    if (!selectedId || !agents.some((a) => a.id === selectedId)) setSelectedId(agents[0].id);
  }, [agents, selectedId, setSelectedId]);

  useEffect(() => {
    const nextId = selectedAgent?.id ?? "";
    const nextSig = selectedAgent ? buildMemberSyncSignature(selectedAgent, uiStyle) : "";
    const switchedAgent = nextId !== refs.activeAgentIdRef.current;
    const idleRemoteSync =
      !switchedAgent && nextSig !== syncedAgentSigRef.current && refs.saveTimerRef.current === null &&
      (!nextId || !refs.savingAgentIdsRef.current.has(nextId));
    if (!switchedAgent && !idleRemoteSync) return;
    refs.activeAgentIdRef.current = nextId;
    syncedAgentSigRef.current = nextSig;
    clearMemberNoticeTimer();
    refs.isComposingRef.current = false;

    if (!selectedAgent) {
      refs.draftRef.current = { draft: null, aliasesText: "" };
      setDraft(null); setAliasesText(""); setOpenPop("none"); setSavingMember(false); setMemberNotice(""); setMemberErr("");
      return;
    }
    const nextDraft: Agent = { ...selectedAgent, reasoningEffort: selectedAgent.reasoningEffort ?? "" };
    const nextAliases = selectedAgent.aliases.join(", ");
    refs.draftRef.current = { draft: nextDraft, aliasesText: nextAliases };
    setDraft(nextDraft); setAliasesText(nextAliases); setOpenPop("none"); setSavingMember(false); setMemberNotice(""); setMemberErr("");
  }, [clearMemberNoticeTimer, selectedAgent, uiStyle, refs, syncedAgentSigRef, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr]);
}

function useMemberHarnessBuckets(harnesses: DetectedHarness[], agents: Agent[]) {
  const installedHarnesses = useMemo(() => harnesses.filter((h) => h.installed), [harnesses]);
  const readyInstalledHarnesses = useMemo(() => installedHarnesses.filter((h) => h.authStatus !== "logged_out"), [installedHarnesses]);
  const unauthInstalledHarnesses = useMemo(() => installedHarnesses.filter((h) => h.authStatus === "logged_out"), [installedHarnesses]);
  const missingHarnesses = useMemo(() => harnesses.filter((h) => !h.installed), [harnesses]);
  const unaddedInstalledHarnesses = useMemo(
    () => readyInstalledHarnesses.filter((h) => !agents.some((a) => a.adapter === h.id)),
    [readyInstalledHarnesses, agents],
  );
  return { installedHarnesses, readyInstalledHarnesses, unauthInstalledHarnesses, missingHarnesses, unaddedInstalledHarnesses };
}

export function useMembersDraft({
  agents, harnesses, presets, uiStyle, initialMemberId, initialMemberDetailTab, onAgentsChanged, loadHarnesses, L,
}: UseMembersDraftOptions) {
  const [selectedId, setSelectedId] = useState<string>(() => initialMemberId ?? agents[0]?.id ?? "");
  const [memberDetailTab, setMemberDetailTab] = useState<"config" | "profile">(initialMemberDetailTab ?? "config");
  const [draft, setDraft] = useState<Agent | null>(null);
  const [aliasesText, setAliasesText] = useState("");
  const [openPop, setOpenPop] = useState<MemberPopover>("none");
  const [avatarGroup, setAvatarGroup] = useState<AvatarGroupId>("builtin");
  const [savingMember, setSavingMember] = useState(false);
  const [memberNotice, setMemberNotice] = useState("");
  const [memberErr, setMemberErr] = useState("");
  const [deletingMemberId, setDeletingMemberId] = useState("");
  const [deleteMemberErr, setDeleteMemberErr] = useState<MemberDeleteErrorState | null>(null);

  const mountedRef = useRef(true);
  const boundHostIdRef = useRef(relayClient.getActiveHostId());
  const draftRef = useRef<{ draft: Agent | null; aliasesText: string }>({ draft: null, aliasesText: "" });
  const activeAgentIdRef = useRef<string>("");
  const syncedAgentSigRef = useRef<string>("");
  const uiStyleRef = useRef<UIStyle>(uiStyle);
  uiStyleRef.current = uiStyle;
  const savedAgentByIdRef = useRef<Map<string, Agent>>(new Map());
  const saveTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const savingAgentIdsRef = useRef<Set<string>>(new Set());
  const deletingAgentIdRef = useRef<string | null>(null);
  const queuedSaveRef = useRef<Map<string, { draft: Agent; aliasesText: string; hostId: string }>>(new Map());
  const deletedAgentIdsRef = useRef<Set<string>>(new Set());
  const isComposingRef = useRef(false);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  const refs = useMemo<MemberPersistenceRefs>(
    () => ({
      mountedRef, boundHostIdRef, draftRef, activeAgentIdRef, syncedAgentSigRef, uiStyleRef, savedAgentByIdRef, saveTimerRef, noticeTimerRef,
      savingAgentIdsRef, deletingAgentIdRef, queuedSaveRef, deletedAgentIdsRef, isComposingRef, onAgentsChangedRef,
    }),
    [],
  );

  const reorder = useMemberDragReorder({ agents, onAgentsChangedRef, onError: setMemberErr });
  const autosave = useMemberAutosave({
    refs, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
  });

  const clearMemberDraftAfterStyleSwitch = useCallback(() => {
    activeAgentIdRef.current = "";
    syncedAgentSigRef.current = "";
    draftRef.current = { draft: null, aliasesText: "" };
    setDeleteMemberErr(null);
  }, []);

  const clearDeleteMemberErr = useCallback(() => setDeleteMemberErr(null), []);

  const handleSelectMember = useCallback(
    (id: string) => {
      if (id === selectedId) return;
      autosave.flushPendingMemberSave();
      setDeleteMemberErr(null);
      setSelectedId(id);
    },
    [autosave.flushPendingMemberSave, selectedId],
  );

  const selectedAgent = useMemo(() => agents.find((a) => a.id === selectedId) ?? null, [agents, selectedId]);

  useMemberDraftSyncEffects({
    agents, selectedId, setSelectedId, selectedAgent, uiStyle, refs, syncedAgentSigRef,
    flushPendingMemberSave: autosave.flushPendingMemberSave, clearMemberNoticeTimer: autosave.clearMemberNoticeTimer,
    setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr,
  });

  const crud = useMemberCrudActions({
    agents, presets, uiStyle, selectedId, setSelectedId, draft, setDraft, setAliasesText,
    setOpenPop, setMemberErr, setDeletingMemberId, setDeleteMemberErr, refs, clearMemberSaveTimer: autosave.clearMemberSaveTimer,
    showTransientNotice: autosave.showTransientNotice, updateMemberDraft: autosave.updateMemberDraft,
    loadHarnesses, L,
  });

  const buckets = useMemberHarnessBuckets(harnesses, agents);
  const activeDeleteErr = resolveMemberDeleteError(deleteMemberErr, draft?.id ?? "");

  return {
    selectedId, selectedAgent, memberDetailTab, setMemberDetailTab, draft, aliasesText,
    openPop, setOpenPop, avatarGroup, setAvatarGroup, savingMember, memberNotice, memberErr,
    deletingMemberId, deleteMemberErr: activeDeleteErr, clearDeleteMemberErr,
    syncingDetected: crud.syncingDetected, scanFeedback: crud.scanFeedback,
    displayedAgents: reorder.displayedAgents, dragState: reorder.dragState,
    memberScrollRef: reorder.memberScrollRef, suppressClickRef: reorder.suppressClickRef,
    isComposingRef, ...buckets,
    clearMemberSaveTimer: autosave.clearMemberSaveTimer,
    flushPendingMemberSave: autosave.flushPendingMemberSave,
    clearMemberDraftAfterStyleSwitch,
    updateMemberDraft: autosave.updateMemberDraft,
    handleProfileFeedback: autosave.handleProfileFeedback,
    handleProfileSaved: autosave.handleProfileSaved,
    handleSelectMember,
    commitAgentOrder: reorder.commitAgentOrder,
    handleMemberPointerDown: reorder.handleMemberPointerDown,
    handleSyncDetected: crud.handleSyncDetected,
    handleResetDefaultName: crud.handleResetDefaultName,
    handleAddFromHarness: crud.handleAddFromHarness,
    handleUploadAvatar: crud.handleUploadAvatar,
    handleDeleteMember: crud.handleDeleteMember,
  };
}
