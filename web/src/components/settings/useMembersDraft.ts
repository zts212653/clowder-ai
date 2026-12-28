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

interface MemberPersistenceState {
  mounted: boolean;
  boundHostId: string;
  draft: { draft: Agent | null; aliasesText: string };
  activeAgentId: string;
  syncedAgentSig: string;
  uiStyle: UIStyle;
  savedAgentById: Map<string, Agent>;
  saveTimer: number | null;
  noticeTimer: number | null;
  savingAgentIds: Set<string>;
  deletingAgentId: string | null;
  queuedSave: Map<string, { draft: Agent; aliasesText: string; hostId: string }>;
  deletedAgentIds: Set<string>;
}

interface MemberPersistenceContext {
  stateRef: React.RefObject<MemberPersistenceState>;
  isComposingRef: React.RefObject<boolean>;
  onAgentsChangedRef: React.RefObject<(nextAgents?: Agent[]) => Promise<void> | void>;
}

function useMemberTimers(
  ctx: MemberPersistenceContext,
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>,
) {
  const clearMemberSaveTimer = useCallback(() => {
    if (ctx.stateRef.current.saveTimer !== null) {
      window.clearTimeout(ctx.stateRef.current.saveTimer);
      ctx.stateRef.current.saveTimer = null;
    }
  }, [ctx.stateRef]);

  const clearMemberNoticeTimer = useCallback(() => {
    if (ctx.stateRef.current.noticeTimer !== null) {
      window.clearTimeout(ctx.stateRef.current.noticeTimer);
      ctx.stateRef.current.noticeTimer = null;
    }
  }, [ctx.stateRef]);

  const showTransientNotice = useCallback(
    (msg: string) => {
      setMemberNotice(msg);
      clearMemberNoticeTimer();
      ctx.stateRef.current.noticeTimer = window.setTimeout(() => {
        ctx.stateRef.current.noticeTimer = null;
        if (ctx.stateRef.current.mounted) setMemberNotice((cur) => (cur === msg ? "" : cur));
      }, MEMBER_SAVED_NOTICE_MS);
    },
    [clearMemberNoticeTimer, ctx.stateRef, setMemberNotice],
  );

  return { clearMemberSaveTimer, clearMemberNoticeTimer, showTransientNotice };
}

interface MemberAutosaveParams {
  ctx: MemberPersistenceContext;
  setDraft: React.Dispatch<React.SetStateAction<Agent | null>>;
  setAliasesText: React.Dispatch<React.SetStateAction<string>>;
  setOpenPop: React.Dispatch<React.SetStateAction<MemberPopover>>;
  setSavingMember: React.Dispatch<React.SetStateAction<boolean>>;
  setMemberNotice: React.Dispatch<React.SetStateAction<string>>;
  setMemberErr: React.Dispatch<React.SetStateAction<string>>;
  L: (zh: string, en: string) => string;
}

function usePersistMember(
  ctx: MemberPersistenceContext,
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
      const st = ctx.stateRef.current;
      const agentId = targetDraft.id;
      const targetHostId = explicitHostId ?? st.boundHostId;
      if (st.deletedAgentIds.has(agentId)) return;

      const saved = st.savedAgentById.get(agentId);
      const parsed = buildMemberUpdatePayload(
        targetDraft, targetAliasesText, saved, Array.from(st.savedAgentById.values()),
      );
      if (!parsed.ok) {
        if (st.mounted && st.activeAgentId === agentId) {
          clearMemberNoticeTimer(); setMemberNotice(""); setMemberErr(parsed.error);
        }
        return;
      }
      if (saved && !hasMemberChanges(parsed.payload, saved)) {
        if (st.mounted && st.activeAgentId === agentId) setMemberErr("");
        return;
      }
      if (st.savingAgentIds.has(agentId)) {
        st.queuedSave.set(agentId, { draft: targetDraft, aliasesText: targetAliasesText, hostId: targetHostId });
        return;
      }

      st.savingAgentIds.add(agentId);
      if (st.mounted && st.activeAgentId === agentId) {
        clearMemberNoticeTimer(); setSavingMember(true); setMemberErr(""); setMemberNotice("");
      }
      try {
        const updated = await api.updateAgent(agentId, parsed.payload, targetHostId);
        st.savedAgentById.set(updated.id, updated);
        if (
          st.mounted &&
          st.activeAgentId === agentId &&
          !st.queuedSave.has(agentId) &&
          st.saveTimer === null &&
          st.draft.draft === targetDraft
        ) {
          const syncedDraft: Agent = { ...updated, reasoningEffort: updated.reasoningEffort ?? "" };
          const syncedAliases = updated.aliases.join(", ");
          st.draft = { draft: syncedDraft, aliasesText: syncedAliases };
          st.syncedAgentSig = buildMemberSyncSignature(updated, st.uiStyle);
          setDraft(syncedDraft);
          setAliasesText(syncedAliases);
        }
        if (relayClient.getActiveHostId() === targetHostId) {
          await ctx.onAgentsChangedRef.current();
        }
        if (st.mounted && st.activeAgentId === agentId && !st.queuedSave.has(agentId)) {
          showTransientNotice(L("已自动保存", "Auto-saved"));
        }
      } catch (e) {
        if (st.mounted && st.activeAgentId === agentId) {
          setOpenPop((current) => (current === "model" ? "none" : current));
          const latestSaved = st.savedAgentById.get(agentId) ?? saved;
          if (
            latestSaved &&
            !st.queuedSave.has(agentId) &&
            st.saveTimer === null &&
            st.draft.draft === targetDraft &&
            shouldRollbackFailedMemberDraft(targetDraft, targetAliasesText, latestSaved)
          ) {
            const revertedDraft: Agent = { ...latestSaved, reasoningEffort: latestSaved.reasoningEffort ?? "" };
            const revertedAliases = latestSaved.aliases.join(", ");
            st.draft = { draft: revertedDraft, aliasesText: revertedAliases };
            st.syncedAgentSig = buildMemberSyncSignature(latestSaved, st.uiStyle);
            setDraft(revertedDraft);
            setAliasesText(revertedAliases);
          }
          setMemberErr(e instanceof Error ? e.message : String(e));
        }
      } finally {
        st.savingAgentIds.delete(agentId);
        const queued = st.queuedSave.get(agentId);
        if (queued && !st.deletedAgentIds.has(agentId)) {
          st.queuedSave.delete(agentId);
          void persistMember(queued.draft, queued.aliasesText, queued.hostId);
        } else if (st.mounted && st.activeAgentId === agentId) {
          setSavingMember(false);
        }
      }
    },
    [clearMemberNoticeTimer, ctx, L, setAliasesText, setDraft, setMemberErr, setMemberNotice, setOpenPop, setSavingMember, showTransientNotice],
  );
  return persistMember;
}

function useMemberAutosave({
  ctx, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
}: MemberAutosaveParams) {
  const { clearMemberSaveTimer, clearMemberNoticeTimer, showTransientNotice } = useMemberTimers(ctx, setMemberNotice);
  const persistMember = usePersistMember(
    ctx, clearMemberNoticeTimer, showTransientNotice, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
  );

  const flushPendingMemberSave = useCallback(() => {
    const st = ctx.stateRef.current;
    const hadPendingTimer = st.saveTimer !== null;
    clearMemberSaveTimer();
    const latest = st.draft;
    if (!latest.draft) return;
    if (hadPendingTimer) { void persistMember(latest.draft, latest.aliasesText); return; }
    const saved = st.savedAgentById.get(latest.draft.id);
    const parsed = buildMemberUpdatePayload(
      latest.draft, latest.aliasesText, saved, Array.from(st.savedAgentById.values()),
    );
    if (parsed.ok && (!saved || hasMemberChanges(parsed.payload, saved))) {
      void persistMember(latest.draft, latest.aliasesText);
    }
  }, [clearMemberSaveTimer, ctx.stateRef, persistMember]);

  const scheduleMemberSave = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      clearMemberSaveTimer();
      if (immediate) { void persistMember(nextDraft, nextAliasesText); return; }
      if (ctx.isComposingRef.current) return;
      ctx.stateRef.current.saveTimer = window.setTimeout(() => {
        ctx.stateRef.current.saveTimer = null;
        const latest = ctx.stateRef.current.draft;
        if (latest.draft && latest.draft.id === nextDraft.id) {
          void persistMember(latest.draft, latest.aliasesText);
        }
      }, MEMBER_AUTOSAVE_DEBOUNCE_MS);
    },
    [clearMemberSaveTimer, ctx.isComposingRef, ctx.stateRef, persistMember],
  );

  const updateMemberDraft = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      ctx.stateRef.current.draft = { draft: nextDraft, aliasesText: nextAliasesText };
      setDraft(nextDraft); setAliasesText(nextAliasesText);
      scheduleMemberSave(nextDraft, nextAliasesText, immediate);
    },
    [ctx.stateRef, scheduleMemberSave, setAliasesText, setDraft],
  );

  const handleProfileFeedback = useCallback((fb: AgentProfileSaveFeedback) => {
    setSavingMember(fb.saving); setMemberErr(fb.error);
    if (fb.notice) showTransientNotice(fb.notice);
    else if (fb.saving || fb.error) setMemberNotice("");
  }, [setMemberErr, setMemberNotice, setSavingMember, showTransientNotice]);

  const handleProfileSaved = useCallback(async (updated: Agent) => {
    ctx.stateRef.current.savedAgentById.set(updated.id, updated);
    await ctx.onAgentsChangedRef.current();
  }, [ctx.onAgentsChangedRef, ctx.stateRef]);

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
  ctx: MemberPersistenceContext;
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
  setOpenPop, setMemberErr, setDeletingMemberId, setDeleteMemberErr, ctx, clearMemberSaveTimer, showTransientNotice,
  updateMemberDraft, loadHarnesses, L,
}: MemberCrudParams) {
  const [syncingDetected, setSyncingDetected] = useState(false);
  const [scanFeedback, setScanFeedback] = useState("");

  const handleSyncDetected = async (adapters?: string[]) => {
    if (syncingDetected) return;
    setMemberErr(""); setScanFeedback(""); setSyncingDetected(true);
    try {
      const res = await api.syncDetectedAgents(adapters);
      await ctx.onAgentsChangedRef.current();
      if (res.created.length > 0 && (!selectedId || agents.length === 0)) setSelectedId(res.created[0].id);
      setScanFeedback(formatSyncDetectedMessage(res, L));
      void loadHarnesses(true);
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
    finally { setSyncingDetected(false); }
  };

  const handleResetDefaultName = async () => {
    if (!draft) return;
    const st = ctx.stateRef.current;
    const targetHostId = st.boundHostId;
    setMemberErr(""); clearMemberSaveTimer();
    try {
      const updated = await api.updateAgent(draft.id, { resetDefaultName: true }, targetHostId);
      st.savedAgentById.set(updated.id, updated);
      const nextDraft: Agent = { ...updated, reasoningEffort: updated.reasoningEffort ?? "" };
      const nextAliases = updated.aliases.join(", ");
      st.draft = { draft: nextDraft, aliasesText: nextAliases };
      st.syncedAgentSig = buildMemberSyncSignature(updated, st.uiStyle);
      setDraft(nextDraft);
      setAliasesText(nextAliases);
      if (relayClient.getActiveHostId() === targetHostId) {
        await ctx.onAgentsChangedRef.current();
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
      await ctx.onAgentsChangedRef.current();
      setSelectedId(created.id);
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleUploadAvatar = async (file: File) => {
    if (!draft) return;
    setMemberErr("");
    try {
      const url = await resizeImageToAvatarDataURL(file);
      const latest = ctx.stateRef.current.draft;
      const base = latest.draft && latest.draft.id === draft.id ? latest.draft : draft;
      updateMemberDraft({ ...base, avatar: url }, latest.aliasesText, true);
      setOpenPop("none");
    } catch (e) { setMemberErr(e instanceof Error ? e.message : String(e)); }
  };

  const handleDeleteMember = async (targetIdOverride?: string) => {
    const st = ctx.stateRef.current;
    const targetId = targetIdOverride ?? draft?.id ?? "";
    if (!targetId || st.deletingAgentId !== null) return false;
    st.deletingAgentId = targetId;
    setDeletingMemberId(targetId);
    setDeleteMemberErr((cur) => (cur?.agentId === targetId ? null : cur));
    clearMemberSaveTimer();
    st.deletedAgentIds.add(targetId);
    st.queuedSave.delete(targetId);
    try {
      const remaining = agents.filter((a) => a.id !== targetId);
      await api.deleteAgent(targetId);
      await ctx.onAgentsChangedRef.current();
      const nextSelected = resolvePostDeleteSelectedId(
        st.activeAgentId,
        targetId,
        remaining,
      );
      if (st.mounted && nextSelected !== null) {
        setSelectedId(nextSelected);
      }
      return true;
    } catch (e) {
      st.deletedAgentIds.delete(targetId);
      if (st.mounted) {
        setDeleteMemberErr({
          agentId: targetId,
          message: e instanceof Error ? e.message : String(e),
        });
      }
      return false;
    } finally {
      if (st.deletingAgentId === targetId) {
        st.deletingAgentId = null;
      }
      if (st.mounted) {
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
  ctx: MemberPersistenceContext;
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
    agents, selectedId, setSelectedId, selectedAgent, uiStyle, ctx,
    flushPendingMemberSave, clearMemberNoticeTimer, setDraft, setAliasesText, setOpenPop,
    setSavingMember, setMemberNotice, setMemberErr,
  } = params;

  useEffect(() => {
    const st = ctx.stateRef.current;
    st.mounted = true;
    return () => {
      flushPendingMemberSave();
      st.mounted = false;
      clearMemberNoticeTimer();
    };
  }, [clearMemberNoticeTimer, ctx.stateRef, flushPendingMemberSave]);

  useEffect(() => {
    const next = new Map<string, Agent>();
    for (const a of agents) next.set(a.id, a);
    ctx.stateRef.current.savedAgentById = next;
  }, [agents, ctx.stateRef]);

  useEffect(() => {
    if (agents.length === 0) { setSelectedId(""); return; }
    if (!selectedId || !agents.some((a) => a.id === selectedId)) setSelectedId(agents[0].id);
  }, [agents, selectedId, setSelectedId]);

  useEffect(() => {
    const st = ctx.stateRef.current;
    const nextId = selectedAgent?.id ?? "";
    const nextSig = selectedAgent ? buildMemberSyncSignature(selectedAgent, uiStyle) : "";
    const switchedAgent = nextId !== st.activeAgentId;
    const idleRemoteSync =
      !switchedAgent && nextSig !== st.syncedAgentSig && st.saveTimer === null &&
      (!nextId || !st.savingAgentIds.has(nextId));
    if (!switchedAgent && !idleRemoteSync) return;
    st.activeAgentId = nextId;
    st.syncedAgentSig = nextSig;
    clearMemberNoticeTimer();
    ctx.isComposingRef.current = false;

    if (!selectedAgent) {
      st.draft = { draft: null, aliasesText: "" };
      setDraft(null); setAliasesText(""); setOpenPop("none"); setSavingMember(false); setMemberNotice(""); setMemberErr("");
      return;
    }
    const nextDraft: Agent = { ...selectedAgent, reasoningEffort: selectedAgent.reasoningEffort ?? "" };
    const nextAliases = selectedAgent.aliases.join(", ");
    st.draft = { draft: nextDraft, aliasesText: nextAliases };
    setDraft(nextDraft); setAliasesText(nextAliases); setOpenPop("none"); setSavingMember(false); setMemberNotice(""); setMemberErr("");
  }, [clearMemberNoticeTimer, ctx, selectedAgent, uiStyle, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr]);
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

  const stateRef = useRef<MemberPersistenceState>({
    mounted: true,
    boundHostId: relayClient.getActiveHostId(),
    draft: { draft: null, aliasesText: "" },
    activeAgentId: "",
    syncedAgentSig: "",
    uiStyle,
    savedAgentById: new Map(),
    saveTimer: null,
    noticeTimer: null,
    savingAgentIds: new Set(),
    deletingAgentId: null,
    queuedSave: new Map(),
    deletedAgentIds: new Set(),
  });
  stateRef.current.uiStyle = uiStyle;
  const isComposingRef = useRef(false);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  const ctx = useMemo<MemberPersistenceContext>(
    () => ({ stateRef, isComposingRef, onAgentsChangedRef }),
    [],
  );

  const reorder = useMemberDragReorder({ agents, onAgentsChangedRef, onError: setMemberErr });
  const autosave = useMemberAutosave({
    ctx, setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr, L,
  });

  const clearMemberDraftAfterStyleSwitch = useCallback(() => {
    stateRef.current.activeAgentId = "";
    stateRef.current.syncedAgentSig = "";
    stateRef.current.draft = { draft: null, aliasesText: "" };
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
    agents, selectedId, setSelectedId, selectedAgent, uiStyle, ctx,
    flushPendingMemberSave: autosave.flushPendingMemberSave, clearMemberNoticeTimer: autosave.clearMemberNoticeTimer,
    setDraft, setAliasesText, setOpenPop, setSavingMember, setMemberNotice, setMemberErr,
  });

  const crud = useMemberCrudActions({
    agents, presets, uiStyle, selectedId, setSelectedId, draft, setDraft, setAliasesText,
    setOpenPop, setMemberErr, setDeletingMemberId, setDeleteMemberErr, ctx, clearMemberSaveTimer: autosave.clearMemberSaveTimer,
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
