import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type Project,
  type Schedule,
  type ScheduleCheckResult,
  type ScheduleRunSummary,
} from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import {
  canCommitTimeForTask,
  createSerialSaveQueue,
  resolveCreateTimeBlock,
  resolveSaveStateAfterPatch,
  shouldClearTimeSaveError,
  type TimeGateState,
} from "./scheduleEditorGuards";
import { createEmptyDraft, scheduleToDraft, type DraftState } from "./scheduleUtils";

export interface UseScheduleEditorArgs {
  agents: Agent[];
  projects: Project[];
  schedules: Schedule[];
  refreshRevision: number;
  onRefresh: () => Promise<void>;
}

function useScheduleRuns(selectedId: string, isNewDraft: boolean, refreshRevision: number) {
  const [runs, setRuns] = useState<ScheduleRunSummary[]>([]);
  const runsSeqRef = useRef(0);

  const loadRuns = useCallback(async (id: string) => {
    const seq = ++runsSeqRef.current;
    if (!id || id === "__new__") {
      setRuns([]);
      return;
    }
    const cacheKey = `${VIEW_CACHE_KEYS.scheduleRunsPrefix}${id}`;
    const hit = getCached<ScheduleRunSummary[]>(cacheKey);
    if (hit) setRuns(hit);
    try {
      const res = await api.listScheduleRuns(id);
      if (seq !== runsSeqRef.current) return;
      const next = res.runs ?? [];
      setCached(cacheKey, next, { bucketPrefix: VIEW_CACHE_KEYS.scheduleRunsPrefix, maxBucketEntries: 24 });
      setRuns(next);
    } catch {
      if (seq === runsSeqRef.current && !hit) setRuns([]);
    }
  }, []);

  useEffect(() => {
    if (!selectedId || isNewDraft) {
      runsSeqRef.current++;
      setRuns([]);
      return;
    }
    void loadRuns(selectedId);
  }, [selectedId, isNewDraft, refreshRevision, loadRuns]);

  return { runs, loadRuns };
}

function buildUpdateSchedulePayload(d: DraftState) {
  return {
    name: d.name.trim(),
    cronExpr: d.cronExpr.trim(),
    timezone: d.timezone.trim(),
    prompt: d.prompt.trim(),
    checkCmd: d.checkCmd.trim(),
    checkTimeoutSec: d.checkTimeoutSec || 30,
    agentIds: d.agentIds,
    projectPaths: d.projectPaths,
    topicMode: d.topicMode,
    topicId: d.topicMode === "reuse" ? d.topicId : "",
    freshSession: d.freshSession,
    enabled: d.enabled,
  };
}

function buildCreateSchedulePayload(d: DraftState) {
  return {
    name: d.name.trim(),
    cronExpr: d.cronExpr.trim(),
    timezone: d.timezone.trim(),
    prompt: d.prompt.trim(),
    checkCmd: d.checkCmd.trim() || undefined,
    checkTimeoutSec: d.checkCmd.trim() ? d.checkTimeoutSec || 30 : undefined,
    agentIds: d.agentIds,
    projectPaths: d.projectPaths,
    topicMode: d.topicMode,
    topicId: d.topicMode === "reuse" && d.topicId ? d.topicId : undefined,
    freshSession: d.freshSession,
    enabled: d.enabled,
  };
}

function useScheduleDraftUpdaters(
  draft: DraftState | null,
  setDraft: React.Dispatch<React.SetStateAction<DraftState | null>>,
  persistPatch: (nextDraft: DraftState) => Promise<void>,
) {
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  const updateDraftImmediate = useCallback(
    (updater: (prev: DraftState) => DraftState) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        if (!next.isNew) {
          if (debounceRef.current !== null) {
            window.clearTimeout(debounceRef.current);
            debounceRef.current = null;
          }
          void persistPatch(next);
        }
        return next;
      });
    },
    [persistPatch, setDraft],
  );

  const updateDraftDebounced = useCallback(
    (updater: (prev: DraftState) => DraftState) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        if (!next.isNew) {
          if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
          debounceRef.current = window.setTimeout(() => {
            debounceRef.current = null;
            void persistPatch(next);
          }, 550);
        }
        return next;
      });
    },
    [persistPatch, setDraft],
  );

  const handleFlushText = useCallback(() => {
    if (!draft || draft.isNew) return;
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
      void persistPatch(draft);
    }
  }, [draft, persistPatch]);

  return { debounceRef, updateDraftImmediate, updateDraftDebounced, handleFlushText };
}

function useScheduleDraftPersistence(params: {
  draft: DraftState | null;
  setDraft: React.Dispatch<React.SetStateAction<DraftState | null>>;
  selectedId: string;
  setSelectedId: React.Dispatch<React.SetStateAction<string>>;
  onRefresh: () => Promise<void>;
  timeGateRef: React.RefObject<TimeGateState>;
  saveErrorFromTimeRef: React.MutableRefObject<boolean>;
  focusTimeErrorRef: React.RefObject<(() => void) | null>;
}) {
  const { draft, setDraft, selectedId, setSelectedId, onRefresh, timeGateRef, saveErrorFromTimeRef, focusTimeErrorRef } = params;
  const { L } = useI18n();
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState("");
  const savedHideRef = useRef<number | null>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    return () => {
      if (savedHideRef.current !== null) window.clearTimeout(savedHideRef.current);
    };
  }, []);

  const flashSaved = useCallback(() => {
    if (savedHideRef.current !== null) {
      window.clearTimeout(savedHideRef.current);
      savedHideRef.current = null;
    }
    const nextState = resolveSaveStateAfterPatch(timeGateRef.current);
    if (nextState !== "saved") {
      setSaveState("idle");
      return;
    }
    saveErrorFromTimeRef.current = false;
    setSaveState("saved");
    setSaveError("");
    savedHideRef.current = window.setTimeout(() => {
      setSaveState((prev) => (prev === "saved" ? "idle" : prev));
    }, 1800);
  }, [timeGateRef, saveErrorFromTimeRef]);

  const queueMapRef = useRef<Map<string, ReturnType<typeof createSerialSaveQueue<DraftState>>>>(new Map());
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const getQueueForTask = useCallback(
    (taskId: string) => {
      let q = queueMapRef.current.get(taskId);
      if (!q) {
        q = createSerialSaveQueue<DraftState>({
          write: async (item) => {
            await api.updateSchedule(item.id, buildUpdateSchedulePayload(item));
          },
          onStart: (item) => {
            if (selectedIdRef.current !== item.id) return;
            setSaveState("saving");
            setSaveError("");
          },
          onSettled: (item, ok, err, hasMore) => {
            if (selectedIdRef.current !== item.id) return;
            if (!ok) {
              setSaveState("error");
              setSaveError(err instanceof Error ? err.message : tr("保存失败", "Save failed"));
              return;
            }
            if (!hasMore) {
              void onRefreshRef.current();
              flashSaved();
            }
          },
        });
        queueMapRef.current.set(taskId, q);
      }
      return q;
    },
    [flashSaved],
  );

  const persistPatch = useCallback(
    async (nextDraft: DraftState) => {
      if (nextDraft.isNew) return;
      if (!nextDraft.name.trim()) {
        setSaveState("error");
        setSaveError(L("任务名称不能为空", "Schedule name cannot be empty"));
        return;
      }
      if (!nextDraft.prompt.trim()) {
        setSaveState("error");
        setSaveError(L("执行指令不能为空", "Prompt cannot be empty"));
        return;
      }
      getQueueForTask(nextDraft.id).enqueue(nextDraft);
    },
    [getQueueForTask, L],
  );

  const updaters = useScheduleDraftUpdaters(draft, setDraft, persistPatch);

  const handleCreateNew = useCallback(async () => {
    if (!draft || !draft.isNew) return;
    const block = resolveCreateTimeBlock(timeGateRef.current);
    if (block === "error") {
      saveErrorFromTimeRef.current = true;
      setSaveState("error");
      setSaveError(timeGateRef.current.error);
      focusTimeErrorRef.current?.();
      return;
    }
    if (block === "pending") {
      saveErrorFromTimeRef.current = true;
      setSaveState("error");
      setSaveError(L("时间规则正在校验中，请稍候再创建", "Time rule is still being validated — please wait"));
      focusTimeErrorRef.current?.();
      return;
    }
    saveErrorFromTimeRef.current = false;
    if (!draft.name.trim()) { setSaveState("error"); setSaveError(L("请填写任务名称", "Please enter a schedule name")); return; }
    if (!draft.prompt.trim()) { setSaveState("error"); setSaveError(L("请填写执行指令", "Please enter a prompt")); return; }
    setSaveState("saving");
    setSaveError("");
    try {
      const created = await api.createSchedule(buildCreateSchedulePayload(draft));
      setSelectedId(created.id);
      setDraft(scheduleToDraft(created));
      await onRefresh();
      flashSaved();
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("创建失败", "Create failed"));
    }
  }, [draft, onRefresh, flashSaved, L, setSelectedId, setDraft, timeGateRef, saveErrorFromTimeRef, focusTimeErrorRef]);

  return {
    saveState, setSaveState, saveError, setSaveError,
    flashSaved, persistPatch, ...updaters, handleCreateNew,
  };
}

function useScheduleManagementActions(params: {
  draft: DraftState | null;
  setDraft: React.Dispatch<React.SetStateAction<DraftState | null>>;
  schedules: Schedule[];
  setSelectedId: React.Dispatch<React.SetStateAction<string>>;
  setSaveState: React.Dispatch<React.SetStateAction<"idle" | "saving" | "saved" | "error">>;
  setSaveError: React.Dispatch<React.SetStateAction<string>>;
  confirmDelete: boolean;
  setConfirmDelete: React.Dispatch<React.SetStateAction<boolean>>;
  updateDraftImmediate: (updater: (prev: DraftState) => DraftState) => void;
  onRefresh: () => Promise<void>;
  flashSaved: () => void;
}) {
  const {
    draft, setDraft, schedules, setSelectedId, setSaveState, setSaveError,
    confirmDelete, setConfirmDelete, updateDraftImmediate, onRefresh, flashSaved,
  } = params;
  const { L } = useI18n();
  const [importing, setImporting] = useState(false);

  const handleDelete = useCallback(async () => {
    if (!draft || draft.isNew) {
      const first = schedules[0];
      setSelectedId(first?.id ?? "");
      setDraft(first ? scheduleToDraft(first) : null);
      setSaveState("idle");
      setSaveError("");
      return;
    }
    if (!confirmDelete) { setConfirmDelete(true); return; }
    try {
      await api.deleteSchedule(draft.id);
      setConfirmDelete(false);
      setSelectedId("");
      setDraft(null);
      await onRefresh();
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("删除失败", "Delete failed"));
    }
  }, [draft, schedules, confirmDelete, onRefresh, L, setSelectedId, setDraft, setSaveState, setSaveError, setConfirmDelete]);

  const handleImportPaseo = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    setSaveError("");
    try {
      const res = await api.importPaseoSchedules();
      await onRefresh();
      if (res.imported.length > 0) {
        setSelectedId(res.imported[0].id);
        setDraft(scheduleToDraft(res.imported[0]));
        flashSaved();
      }
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("导入失败", "Import failed"));
    } finally {
      setImporting(false);
    }
  }, [importing, onRefresh, flashSaved, L, setSelectedId, setDraft, setSaveState, setSaveError]);

  const handlePickProjectDir = useCallback(async () => {
    if (!draft) return;
    try {
      const picked = (await api.pickFolder()).path;
      if (picked && !draft.projectPaths.includes(picked)) {
        updateDraftImmediate((prev) => ({
          ...prev, projectPaths: prev.projectPaths.includes(picked) ? prev.projectPaths : [...prev.projectPaths, picked],
        }));
      }
    } catch {
      // User cancelled native picker
    }
  }, [draft, updateDraftImmediate]);

  return { importing, handleDelete, handleImportPaseo, handlePickProjectDir };
}

function useScheduleActions(params: {
  saveError: string;
  selectedSchedule: Schedule | null;
  draft: DraftState | null;
  setDraft: React.Dispatch<React.SetStateAction<DraftState | null>>;
  schedules: Schedule[];
  setSelectedId: React.Dispatch<React.SetStateAction<string>>;
  setCheckSectionOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setTestResult: React.Dispatch<React.SetStateAction<ScheduleCheckResult | null>>;
  setTestResultFromRun: React.Dispatch<React.SetStateAction<boolean>>;
  setSaveState: React.Dispatch<React.SetStateAction<"idle" | "saving" | "saved" | "error">>;
  setSaveError: React.Dispatch<React.SetStateAction<string>>;
  confirmDelete: boolean;
  setConfirmDelete: React.Dispatch<React.SetStateAction<boolean>>;
  handleFlushText: () => void;
  updateDraftImmediate: (updater: (prev: DraftState) => DraftState) => void;
  loadRuns: (id: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  flashSaved: () => void;
}) {
  const {
    draft, setDraft, setCheckSectionOpen, setTestResult, setTestResultFromRun,
    setSaveState, setSaveError, handleFlushText, loadRuns, onRefresh, flashSaved,
  } = params;
  const { L } = useI18n();
  const [testingCheck, setTestingCheck] = useState(false);
  const [runningNow, setRunningNow] = useState(false);

  const [dismissingError, setDismissingError] = useState(false);
  const handleDismissError = async () => {
    if (!draft || draft.isNew || dismissingError || params.selectedSchedule?.lastStatus === "running") return;
    const failure = L("关闭提示失败，请重试", "Failed to dismiss error. Try again.");
    if (params.saveError === failure) setSaveState("idle");
    setDismissingError(true);
    try {
      await api.updateSchedule(draft.id, { clearError: true });
      await onRefresh();
    } catch {
      setSaveState("error");
      setSaveError(failure);
    } finally {
      setDismissingError(false);
    }
  };

  const mgmt = useScheduleManagementActions(params);

  const handleTestCheck = useCallback(async () => {
    if (!draft || testingCheck) return;
    const cmd = draft.checkCmd.trim();
    if (!cmd) {
      setSaveState("error");
      setSaveError(L("请先填写前置条件脚本", "Please enter a pre-flight check script first"));
      return;
    }
    setTestingCheck(true);
    setSaveError("");
    setTestResultFromRun(false);
    try {
      setTestResult(await api.testScheduleCheck(draft.isNew ? null : draft.id, {
        checkCmd: cmd, checkTimeoutSec: draft.checkTimeoutSec || 30,
        projectPaths: draft.projectPaths, name: draft.name.trim() || undefined,
      }));
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("试跑失败", "Test run failed"));
    } finally {
      setTestingCheck(false);
    }
  }, [draft, testingCheck, L, setSaveState, setSaveError, setTestResultFromRun, setTestResult]);

  const handleRunNow = useCallback(async (skipCheck = false) => {
    if (!draft || draft.isNew || runningNow) return;
    handleFlushText();
    setRunningNow(true);
    setSaveError("");
    try {
      const res = await api.runScheduleNow(draft.id, { skipCheck });
      await onRefresh();
      await loadRuns(draft.id);
      if (res.triggered) {
        if (res.checkResult?.status === "error") {
          setCheckSectionOpen(true);
        }
        setTestResult(res.checkResult ?? null);
        setTestResultFromRun(false);
        if (res.topicId && draft.topicMode === "reuse" && !draft.topicId) {
          setDraft((prev) => (prev ? { ...prev, topicId: res.topicId } : prev));
        }
        flashSaved();
      } else if (res.checkResult) {
        setCheckSectionOpen(true);
        setTestResult(res.checkResult);
        setTestResultFromRun(true);
      }
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("触发失败", "Run failed"));
    } finally {
      setRunningNow(false);
    }
  }, [draft, runningNow, handleFlushText, onRefresh, loadRuns, flashSaved, L, setSaveState, setSaveError, setTestResult, setTestResultFromRun, setDraft, setCheckSectionOpen]);

  return { dismissingError, handleDismissError, testingCheck, runningNow, handleTestCheck, handleRunNow, ...mgmt };
}

export function useScheduleEditor({ agents, projects, schedules, refreshRevision, onRefresh }: UseScheduleEditorArgs) {
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [checkSectionOpen, setCheckSectionOpen] = useState(false);
  const [testResult, setTestResult] = useState<ScheduleCheckResult | null>(null);
  const [testResultFromRun, setTestResultFromRun] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const timeGateRef = useRef<TimeGateState>({ error: "", pending: false });
  const saveErrorFromTimeRef = useRef(false);
  const focusTimeErrorRef = useRef<(() => void) | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const registerFocusTimeError = useCallback((fn: (() => void) | null) => {
    focusTimeErrorRef.current = fn;
  }, []);

  const persist = useScheduleDraftPersistence({
    draft, setDraft, selectedId, setSelectedId, onRefresh, timeGateRef, saveErrorFromTimeRef, focusTimeErrorRef,
  });
  const { runs, loadRuns } = useScheduleRuns(selectedId, Boolean(draft?.isNew), refreshRevision);
  const { saveState, setSaveState, setSaveError, debounceRef, persistPatch, updateDraftImmediate } = persist;

  const setTimeGate = useCallback((gate: TimeGateState) => {
    timeGateRef.current = gate;
    if (shouldClearTimeSaveError(gate, saveErrorFromTimeRef.current)) {
      saveErrorFromTimeRef.current = false;
      setSaveError("");
      setSaveState((prev) => (prev === "error" ? "idle" : prev));
    }
  }, [setSaveError, setSaveState]);

  const commitTime = useCallback(
    (originScheduleId: string, next: { cronExpr?: string; timezone?: string }) => {
      if (!canCommitTimeForTask(originScheduleId, selectedIdRef.current)) return;
      updateDraftImmediate((prev) => {
        if (!canCommitTimeForTask(originScheduleId, prev.id)) return prev;
        return {
          ...prev,
          ...(next.cronExpr !== undefined ? { cronExpr: next.cronExpr } : {}),
          ...(next.timezone !== undefined ? { timezone: next.timezone } : {}),
        };
      });
    },
    [updateDraftImmediate],
  );

  useEffect(() => {
    if (draft?.isNew) return;
    if (schedules.length === 0) { setSelectedId(""); setDraft(null); return; }
    const found = schedules.find((s) => s.id === selectedId) ?? schedules[0];
    if (found && found.id !== selectedId) {
      setSelectedId(found.id);
      setDraft(scheduleToDraft(found));
      setCheckSectionOpen(Boolean(found.checkCmd?.trim()));
      setTestResult(null); setTestResultFromRun(false); setConfirmDelete(false);
      timeGateRef.current = { error: "", pending: false };
      saveErrorFromTimeRef.current = false;
      setSaveState("idle"); setSaveError("");
    } else if (found && !draft) {
      setDraft(scheduleToDraft(found));
      setCheckSectionOpen(Boolean(found.checkCmd?.trim()));
    } else if (found && draft && draft.id === found.id && saveState !== "saving" && found.topicId !== draft.topicId && !draft.topicId) {
      setDraft((prev) => (prev ? { ...prev, topicId: found.topicId ?? "" } : prev));
    }
  }, [schedules, selectedId, draft, saveState, setSaveState, setSaveError]);

  const selectedSchedule = useMemo(() => schedules.find((s) => s.id === selectedId) ?? null, [schedules, selectedId]);

  const handleStartNew = useCallback(() => {
    if (debounceRef.current !== null) { window.clearTimeout(debounceRef.current); debounceRef.current = null; }
    setSelectedId("__new__"); setDraft(createEmptyDraft(agents, projects));
    setCheckSectionOpen(false); setTestResult(null);
    timeGateRef.current = { error: "", pending: false };
    saveErrorFromTimeRef.current = false;
    setTestResultFromRun(false); setConfirmDelete(false); setSaveState("idle"); setSaveError("");
  }, [agents, projects, debounceRef, setSaveState, setSaveError]);

  const handleSelect = useCallback((s: Schedule) => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current); debounceRef.current = null;
      if (draft && !draft.isNew) void persistPatch(draft);
    }
    setSelectedId(s.id); setDraft(scheduleToDraft(s));
    setCheckSectionOpen(Boolean(s.checkCmd?.trim()));
    timeGateRef.current = { error: "", pending: false };
    saveErrorFromTimeRef.current = false;
    setTestResult(null); setTestResultFromRun(false); setConfirmDelete(false);
    setSaveState("idle"); setSaveError("");
  }, [draft, persistPatch, debounceRef, setSaveState, setSaveError]);

  const actions = useScheduleActions({
    selectedSchedule, saveError: persist.saveError,
    draft, setDraft, schedules, setSelectedId, setCheckSectionOpen, setTestResult, setTestResultFromRun,
    setSaveState, setSaveError, confirmDelete, setConfirmDelete,
    handleFlushText: persist.handleFlushText, updateDraftImmediate: persist.updateDraftImmediate,
    loadRuns, onRefresh, flashSaved: persist.flashSaved,
  });

  return {
    selectedId, selectedSchedule, draft, setDraft, runs,
    checkSectionOpen, setCheckSectionOpen, testResult, setTestResult, testResultFromRun, setTestResultFromRun,
    saveState: persist.saveState, saveError: persist.saveError, confirmDelete,
    updateDraftImmediate: persist.updateDraftImmediate, updateDraftDebounced: persist.updateDraftDebounced,
    commitTime, setTimeGate, registerFocusTimeError,
    handleFlushText: persist.handleFlushText, handleCreateNew: persist.handleCreateNew,
    handleStartNew, handleSelect, ...actions,
  };
}
