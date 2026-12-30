import { Bug, Lightbulb, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, isAgentReady, type Agent } from "../lib/api";
import { captureDesktopFeedbackAuth, supportsDesktopPluginAuth } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";
import { relayClient } from "../lib/relayClient";
import { useUIStyle } from "../lib/uiStyle";
import { Checkbox } from "../ui/Checkbox";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackIssue,
  feedbackOSLabel,
  feedbackVersionLabel,
  FEEDBACK_TYPE_OPTIONS,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
  resolveFeedbackChannel,
  saveFeedbackDraft,
  validateFeedbackInput,
  type FeedbackDraft,
  type FeedbackRecord,
  type FeedbackStatus,
  type ResolvedFeedbackChannel,
} from "../lib/feedback.ts";
import { writeTextToClipboard } from "../lib/messageCopy";
import {
  FeedbackAnalysisCard,
  FeedbackLinkedTopicBanner,
  FeedbackRecordsCard,
  FeedbackResultBanners,
  type FallbackResult,
} from "./FeedbackSections";
import {
  FeedbackSubmitControls,
  resolveFeedbackStatusMeta,
  type FeedbackBusy,
} from "./FeedbackSubmitSection";
import "./FeedbackView.css";

interface FeedbackViewProps {
  agents: Agent[];
  initialDraft?: FeedbackDraft | null;
  onConsumeInitialDraft?: () => void;
  onOpenTopic: (topicId: string) => void;
  onOpenMemberSettings: () => void;
  onCreateAnalysisTopic: (input: {
    agentId: string;
    title: string;
    prompt: string;
  }) => Promise<{ id: string; title: string }>;
}

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

const FEEDBACK_STATUS_TIMEOUT_MS = 6_000;

function useFeedbackStatus() {
  const { L } = useI18n();
  const [status, setStatus] = useState<FeedbackStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [records, setRecords] = useState<FeedbackRecord[]>([]);
  const [recordsSyncing, setRecordsSyncing] = useState(false);
  const [recordsRemoving, setRecordsRemoving] = useState(false);
  const statusReqSeqRef = useRef(0);
  const recordsSyncSeqRef = useRef(0);
  const refreshStatusRef = useRef<(forceRecordSync?: boolean, skipRecordSync?: boolean) => Promise<void>>(async () => {});

  const syncRecords = useCallback(async (force: boolean) => {
    const seq = ++recordsSyncSeqRef.current;
    setRecordsSyncing(true);
    try {
      const res = await api.syncFeedbackRecords({ force });
      if (seq !== recordsSyncSeqRef.current) return;
      if (Array.isArray(res.records)) setRecords(res.records);
      if (res.authExpired) {
        void refreshStatusRef.current(false, true);
      }
    } catch {
      // Non-blocking: retain cached local state on transient network errors.
    } finally {
      if (seq === recordsSyncSeqRef.current) setRecordsSyncing(false);
    }
  }, []);

  const refreshStatus = useCallback(async (forceRecordSync = false, skipRecordSync = false) => {
    const seq = ++statusReqSeqRef.current;
    setStatusLoading(true);
    setStatusError("");
    try {
      const next = await api.getFeedbackStatus({ timeoutMs: FEEDBACK_STATUS_TIMEOUT_MS });
      if (seq !== statusReqSeqRef.current) return;
      setStatus(next);
      const nextRecords = Array.isArray(next.records) ? next.records : [];
      setRecords(nextRecords);
      if (!skipRecordSync && nextRecords.some((rec) => rec.state !== "closed")) {
        void syncRecords(forceRecordSync);
      }
    } catch (e) {
      if (seq !== statusReqSeqRef.current) return;
      setStatus(null);
      setStatusError(errText(e, L("检测反馈通道状态失败", "Failed to check feedback channel status")));
    } finally {
      if (seq === statusReqSeqRef.current) setStatusLoading(false);
    }
  }, [L, syncRecords]);

  refreshStatusRef.current = refreshStatus;

  const removeRecords = useCallback(async (body: { url?: string; closedOnly?: boolean }) => {
    if (recordsRemoving) return;
    setRecordsRemoving(true);
    // Cancel any in-flight state sync so stale snapshots do not re-add removed items.
    recordsSyncSeqRef.current += 1;
    setRecordsSyncing(false);
    try {
      const res = await api.removeFeedbackRecords(body);
      if (Array.isArray(res.records)) setRecords(res.records);
    } catch {
      // Leave current list intact if local delete failed.
    } finally {
      setRecordsRemoving(false);
    }
  }, [recordsRemoving]);

  useEffect(() => {
    void refreshStatus(false);
  }, [refreshStatus]);

  return {
    status,
    statusLoading,
    statusError,
    records,
    setRecords,
    recordsSyncing,
    recordsRemoving,
    refreshStatus,
    syncRecords,
    removeRecords,
  };
}

interface FeedbackFormFieldsProps {
  draft: FeedbackDraft;
  inputLocked: boolean;
  hasVersion: boolean;
  hasOS: boolean;
  version: string;
  osName: string;
  statusLoading: boolean;
  patchDraft: (patch: Partial<FeedbackDraft>) => void;
}

function FeedbackFormFields({
  draft,
  inputLocked,
  hasVersion,
  hasOS,
  version,
  osName,
  statusLoading,
  patchDraft,
}: FeedbackFormFieldsProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="feedback-field" role="group" aria-label={L("问题类型", "Category")}>
        <span className="feedback-label">{L("问题类型", "Category")}</span>
        <div className="feedback-type-group">
          {FEEDBACK_TYPE_OPTIONS.map((opt) => {
            const Icon = opt.value === "bug" ? Bug : opt.value === "feature" ? Lightbulb : Sparkles;
            return (
              <button
                key={opt.value}
                type="button"
                className={`feedback-type-btn${draft.type === opt.value ? " is-active" : ""}`}
                aria-pressed={draft.type === opt.value}
                disabled={inputLocked}
                onClick={() => patchDraft({ type: opt.value })}
              >
                <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="field">
        <label htmlFor="feedback-title">{L("标题", "Title")}</label>
        <input
          id="feedback-title"
          value={draft.title}
          maxLength={256}
          disabled={inputLocked}
          placeholder={L("一句话概括问题或建议", "Short summary of the issue or idea")}
          onChange={(e) => patchDraft({ title: e.target.value })}
        />
      </div>
      <div className="field">
        <label htmlFor="feedback-description">{L("问题描述", "Description")}</label>
        <textarea
          id="feedback-description"
          rows={3}
          value={draft.description}
          disabled={inputLocked}
          placeholder={L("描述发生了什么、如何复现、期望结果或改进建议…", "Describe what happened, steps to reproduce, expected behavior, or suggestions…")}
          onChange={(e) => patchDraft({ description: e.target.value })}
        />
      </div>

      <div className="feedback-env-opts" aria-label={L("环境信息", "Environment")}>
        <Checkbox
          className="feedback-check"
          size="sm"
          checked={hasVersion && draft.includeVersion}
          disabled={!hasVersion || inputLocked}
          onChange={(checked) => patchDraft({ includeVersion: checked })}
        >
          {L("猫咖版本", "Clowder version")}{" "}
          <strong>
            {hasVersion
              ? feedbackVersionLabel(version)
              : statusLoading
                ? L("检测中…", "Detecting…")
                : L("暂不可用", "Unavailable")}
          </strong>
        </Checkbox>
        <Checkbox
          className="feedback-check"
          size="sm"
          checked={hasOS && draft.includeOS}
          disabled={!hasOS || inputLocked}
          onChange={(checked) => patchDraft({ includeOS: checked })}
        >
          {L("操作系统", "OS")}{" "}
          <strong>
            {hasOS
              ? feedbackOSLabel(osName)
              : statusLoading
                ? L("检测中…", "Detecting…")
                : L("暂不可用", "Unavailable")}
          </strong>
        </Checkbox>
      </div>
    </>
  );
}

interface UseFeedbackSubmitArgs {
  draft: FeedbackDraft;
  setDraft: React.Dispatch<React.SetStateAction<FeedbackDraft>>;
  feedbackInput: Parameters<typeof buildFeedbackIssue>[0];
  channel: ResolvedFeedbackChannel;
  canDesktopBrowserAuth: boolean;
  busyRef: React.MutableRefObject<boolean>;
  setBusy: (b: FeedbackBusy) => void;
  setError: (e: string) => void;
  setNotice: (e: string) => void;
  setSubmitFailed: (v: boolean) => void;
  setSubmitSuccess: (v: { record: FeedbackRecord; historySaved: boolean } | null) => void;
  setFallbackResult: React.Dispatch<React.SetStateAction<FallbackResult | null>>;
  setRecords: React.Dispatch<React.SetStateAction<FeedbackRecord[]>>;
  refreshStatus: () => Promise<void>;
  ensureDraftValid: () => boolean;
}

function isFeedbackAuthRequiredError(
  err: unknown,
): err is ApiError & { data: { authRequired: true; pluginId?: string; canBrowserAuth?: boolean } } {
  return err instanceof ApiError && err.data?.authRequired === true;
}

function useFeedbackSubmitActions({
  draft,
  setDraft,
  feedbackInput,
  channel,
  canDesktopBrowserAuth,
  busyRef,
  setBusy,
  setError,
  setNotice,
  setSubmitFailed,
  setSubmitSuccess,
  setFallbackResult,
  setRecords,
  refreshStatus,
  ensureDraftValid,
}: UseFeedbackSubmitArgs) {
  const { L } = useI18n();

  const sendDirectRequest = useCallback(async () => {
    const res = await api.submitFeedback({
      type: draft.type,
      title: draft.title,
      description: draft.description,
      includeVersion: draft.includeVersion,
      includeOS: draft.includeOS,
      analysisTopicId: draft.analysisTopicId || undefined,
      analysisTopicTitle: draft.analysisTopicTitle || undefined,
    });
    if (res.historySaved) setRecords((prev) => [res.record, ...prev].slice(0, 50));
    setSubmitSuccess({ record: res.record, historySaved: res.historySaved });
    const nextDraft: FeedbackDraft = {
      ...draft,
      title: "",
      description: "",
      analysisTopicId: "",
      analysisTopicTitle: "",
      adoptedMessageId: "",
    };
    setDraft(nextDraft);
    saveFeedbackDraft(nextDraft);
  }, [draft, setDraft, setRecords, setSubmitSuccess]);

  const submitDirect = useCallback(async () => {
    if (busyRef.current || !ensureDraftValid()) return;
    busyRef.current = true;
    setBusy("submit");
    setError("");
    setNotice("");
    setSubmitFailed(false);
    setSubmitSuccess(null);
    try {
      await sendDirectRequest();
    } catch (e) {
      if (isFeedbackAuthRequiredError(e) && (e.data.canBrowserAuth || canDesktopBrowserAuth) && supportsDesktopPluginAuth() && !relayClient.isRemoteMode()) {
        setBusy("auth");
        try {
          const authRes = await captureDesktopFeedbackAuth(e.data.pluginId || channel.pluginId);
          if (authRes.ok) {
            setBusy("submit");
            await sendDirectRequest();
            void refreshStatus();
            return;
          }
          if (authRes.cancelled) {
            void refreshStatus();
            setNotice(L("已取消登录，草稿已保留。", "Sign-in cancelled. Your draft is preserved."));
            return;
          }
        } catch (authErr) {
          setError(errText(authErr, L("登录失败，请重试", "Sign-in failed. Please try again.")));
          setSubmitFailed(true);
          return;
        }
      }
      if (isFeedbackAuthRequiredError(e)) void refreshStatus();
      setError(errText(e, L("提交失败，请重试", "Submission failed. Please try again.")));
      setSubmitFailed(true);
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, busyRef, canDesktopBrowserAuth, channel.pluginId, ensureDraftValid, refreshStatus, sendDirectRequest, setBusy, setError, setNotice, setSubmitFailed, setSubmitSuccess]);

  const signInBrowserAuth = useCallback(
    async (submitAfter: boolean) => {
      if (busyRef.current || !canDesktopBrowserAuth) return;
      if (submitAfter && !ensureDraftValid()) return;
      busyRef.current = true;
      setBusy("auth");
      setError("");
      setNotice("");
      setSubmitFailed(false);
      setSubmitSuccess(null);
      try {
        const res = await captureDesktopFeedbackAuth(channel.pluginId);
        if (res.cancelled) {
          setNotice(L("已取消登录。", "Sign-in cancelled."));
          return;
        }
        if (!res.ok) {
          setError(L("未完成登录，请重试。", "Sign-in did not complete. Please try again."));
          return;
        }
        if (submitAfter) {
          setBusy("submit");
          await sendDirectRequest();
          void refreshStatus();
          return;
        }
        await refreshStatus();
        setNotice(L(`已登录 ${channel.provider}，现在可以直接提交反馈。`, `Signed in to ${channel.provider}. Ready to submit directly.`));
      } catch (e) {
        setError(errText(e, L("登录失败，请重试", "Sign-in failed. Please try again.")));
        setSubmitFailed(submitAfter);
      } finally {
        busyRef.current = false;
        setBusy("");
      }
    },
    [L, busyRef, canDesktopBrowserAuth, channel.pluginId, channel.provider, ensureDraftValid, refreshStatus, sendDirectRequest, setBusy, setError, setNotice, setSubmitFailed, setSubmitSuccess],
  );

  const submitBrowser = useCallback(async () => {
    if (busyRef.current || !ensureDraftValid()) return;
    busyRef.current = true;
    setBusy("fallback");
    setError("");
    setSubmitFailed(false);
    try {
      const { markdown, url, bodyIncluded } = buildFeedbackIssue(feedbackInput);
      const copyPromise = writeTextToClipboard(markdown);
      const openPromise = openExternalLink(url, { silent: true }).catch(() => false);
      const [copyOk, openOk] = await Promise.all([copyPromise, openPromise]);
      setFallbackResult({ openOk, copyOk, bodyIncluded, url, markdown });
    } catch (e) {
      setError(errText(e, L("无法打开浏览器或复制 Markdown，请重试", "Could not open browser or copy Markdown. Please try again.")));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, busyRef, ensureDraftValid, feedbackInput, setBusy, setError, setFallbackResult, setSubmitFailed]);

  return { submitDirect, signInBrowserAuth, submitBrowser };
}

interface UseFeedbackAnalysisArgs {
  agents: Agent[];
  selectedAgent: Agent | null;
  draft: FeedbackDraft;
  setDraft: React.Dispatch<React.SetStateAction<FeedbackDraft>>;
  feedbackInput: Parameters<typeof buildFeedbackIssue>[0];
  channel: ResolvedFeedbackChannel;
  busyRef: React.MutableRefObject<boolean>;
  setBusy: (b: FeedbackBusy) => void;
  setError: (e: string) => void;
  setAnalysisError: (e: string) => void;
  setNotice: (e: string) => void;
  setSubmitFailed: (v: boolean) => void;
  setSubmitSuccess: (v: { record: FeedbackRecord; historySaved: boolean } | null) => void;
  setFallbackResult: React.Dispatch<React.SetStateAction<FallbackResult | null>>;
  ensureDraftValid: () => boolean;
  onOpenTopic: (topicId: string) => void;
  onCreateAnalysisTopic: FeedbackViewProps["onCreateAnalysisTopic"];
}

function useFeedbackAnalysisActions(args: UseFeedbackAnalysisArgs) {
  const {
    agents, selectedAgent, draft, setDraft, feedbackInput, channel, busyRef, setBusy,
    setError, setAnalysisError, setNotice, setSubmitFailed, setSubmitSuccess,
    setFallbackResult, ensureDraftValid, onOpenTopic, onCreateAnalysisTopic,
  } = args;
  const { L } = useI18n();
  const { presets } = useUIStyle();

  const startAnalysis = useCallback(async () => {
    if (busyRef.current || !selectedAgent || !ensureDraftValid()) return;
    busyRef.current = true;
    setBusy("analysis");
    setError(""); setAnalysisError(""); setNotice(""); setSubmitFailed(false);
    let created: { id: string; title: string };
    try {
      let logSummary = "";
      try { logSummary = (await api.getFeedbackLogSummary()).logSummary || ""; } catch { /* optional */ }
      created = await onCreateAnalysisTopic({
        agentId: selectedAgent.id,
        title: buildAnalysisTopicTitle(feedbackInput.title, agents, presets),
        prompt: buildAnalysisInstruction({
          ...feedbackInput,
          logSummary,
          provider: channel.provider,
          cliName: channel.cliName,
          agents,
          presets,
        }),
      });
      saveFeedbackDraft({
        ...draft, analysisTopicId: created.id, analysisTopicTitle: created.title, adoptedMessageId: "",
      });
    } catch (e) {
      setAnalysisError(errText(e, L("创建分析话题失败，请重试", "Failed to create analysis topic. Please try again.")));
      return;
    } finally {
      busyRef.current = false;
      setBusy("");
    }
    onOpenTopic(created.id);
  }, [L, agents, busyRef, channel.cliName, channel.provider, draft, ensureDraftValid, feedbackInput, onCreateAnalysisTopic, onOpenTopic, presets, selectedAgent, setAnalysisError, setBusy, setError, setNotice, setSubmitFailed]);

  const adoptAnalysis = useCallback(async () => {
    const topicId = draft.analysisTopicId;
    if (!topicId || busyRef.current) return;
    busyRef.current = true;
    setBusy("adopt");
    setError(""); setNotice(""); setSubmitFailed(false);
    try {
      const res = await api.listMessages(topicId, { limit: 100 });
      const reply = findLatestCompleteAgentReply(res.messages ?? []);
      if (!reply) {
        setError(L("关联话题里还没有已完成的猫回复。", "No completed agent reply in the linked topic yet."));
        return;
      }
      if (draft.adoptedMessageId === reply.id) {
        setNotice(L("已采用这条最新回复，未重复加入。", "This reply was already applied."));
        return;
      }
      const nextDescription = appendAdoptedAnalysis(draft.description, reply.content);
      if (nextDescription === draft.description) {
        setDraft((prev) => ({ ...prev, adoptedMessageId: reply.id }));
        setNotice(L("分析结果已在描述中，未重复加入。", "Analysis is already included in the description."));
        return;
      }
      setDraft((prev) => ({ ...prev, description: nextDescription, adoptedMessageId: reply.id }));
      setSubmitSuccess(null); setFallbackResult(null);
      setNotice(
        L(
          "已把最新猫回复脱敏追加到描述，请修改确认后再提交。",
          "Sanitized reply appended to description. Review and edit before submitting.",
        ),
      );
    } catch (e) {
      setError(errText(e, L("读取分析结果失败，请重试", "Failed to load analysis. Please try again.")));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, busyRef, draft.adoptedMessageId, draft.analysisTopicId, draft.description, setBusy, setDraft, setError, setFallbackResult, setNotice, setSubmitFailed, setSubmitSuccess]);

  return { startAnalysis, adoptAnalysis };
}

function useFeedbackController({
  agents, initialDraft, onConsumeInitialDraft, onOpenTopic, onCreateAnalysisTopic,
}: Pick<FeedbackViewProps, "agents" | "initialDraft" | "onConsumeInitialDraft" | "onOpenTopic" | "onCreateAnalysisTopic">) {
  const { L } = useI18n();
  const [draft, setDraft] = useState<FeedbackDraft>(() => initialDraft ?? loadFeedbackDraft());
  const {
    status,
    statusLoading,
    statusError,
    records,
    setRecords,
    recordsSyncing,
    recordsRemoving,
    refreshStatus,
    syncRecords,
    removeRecords,
  } = useFeedbackStatus();
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [busy, setBusy] = useState<FeedbackBusy>("");
  const [error, setError] = useState("");
  const [analysisError, setAnalysisError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitSuccess, setSubmitSuccess] = useState<{ record: FeedbackRecord; historySaved: boolean } | null>(null);
  const [fallbackResult, setFallbackResult] = useState<FallbackResult | null>(null);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState("");
  const busyRef = useRef(false);
  const appliedInitialDraftRef = useRef<FeedbackDraft | null | undefined>(null);

  useEffect(() => {
    if (!initialDraft) return;
    if (initialDraft !== appliedInitialDraftRef.current) {
      appliedInitialDraftRef.current = initialDraft;
      setDraft(initialDraft);
    }
    onConsumeInitialDraft?.();
  }, [initialDraft, onConsumeInitialDraft]);

  useEffect(() => {
    if (!saveFeedbackDraft(draft)) {
      setNotice((prev) =>
        prev || L("浏览器本地存储不可用，当前草稿仅保留在本窗口，请及时提交或复制备份。", "Local storage is unavailable. This draft is kept in memory only — please submit or copy it."),
      );
    }
  }, [L, draft]);

  const channel = useMemo(() => resolveFeedbackChannel(status), [status]);
  const directReady = Boolean(channel.directReady && !statusError);
  const canDesktopBrowserAuth = Boolean(channel.canBrowserAuth && !statusError && supportsDesktopPluginAuth() && !relayClient.isRemoteMode());
  const draftComplete = Boolean(draft.title.trim() && draft.description.trim());
  const version = status?.version?.trim() || "";
  const osName = status?.os?.trim() || "";
  const feedbackInput = useMemo(
    () => ({
      type: draft.type, title: draft.title, description: draft.description,
      includeVersion: Boolean(version) && draft.includeVersion,
      includeOS: Boolean(osName) && draft.includeOS, version, os: osName,
      newIssueUrl: channel.newIssueUrl,
    }),
    [channel.newIssueUrl, draft, osName, version],
  );
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const selectedAgent = useMemo(
    () => readyAgents.find((a) => a.id === selectedAgentId) ?? readyAgents[0] ?? null,
    [readyAgents, selectedAgentId],
  );

  const patchDraft = useCallback((patch: Partial<FeedbackDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError(""); setAnalysisError(""); setNotice("");
    setSubmitSuccess(null); setFallbackResult(null); setSubmitFailed(false);
  }, []);

  const ensureDraftValid = useCallback((): boolean => {
    const invalid = validateFeedbackInput(draft);
    if (!invalid) return true;
    setError(invalid);
    return false;
  }, [draft]);

  const { submitDirect, signInBrowserAuth, submitBrowser } = useFeedbackSubmitActions({
    draft, setDraft, feedbackInput, channel, canDesktopBrowserAuth, busyRef, setBusy, setError,
    setNotice, setSubmitFailed, setSubmitSuccess, setFallbackResult, setRecords, refreshStatus, ensureDraftValid,
  });
  const { startAnalysis, adoptAnalysis } = useFeedbackAnalysisActions({
    agents, selectedAgent, draft, setDraft, feedbackInput, channel, busyRef, setBusy,
    setError, setAnalysisError, setNotice, setSubmitFailed, setSubmitSuccess,
    setFallbackResult, ensureDraftValid, onOpenTopic, onCreateAnalysisTopic,
  });

  const copyCommand = useCallback(async (cmd: string) => {
    setSubmitFailed(false);
    if (!(await writeTextToClipboard(cmd))) {
      setCopiedCmd("");
      setError(L(`未能复制命令，请手动运行 ${cmd}`, `Could not copy command. Please run \`${cmd}\` manually.`));
      return;
    }
    setError("");
    setCopiedCmd(cmd);
  }, [L]);

  const { statusHint, statusAction } = resolveFeedbackStatusMeta({
    channel, statusLoading, statusError, directReady, canDesktopBrowserAuth, copiedCmd, copyCommand, L,
  });

  const handlePrimaryAction = useCallback(() => {
    if (directReady) {
      void submitDirect();
      return;
    }
    if (canDesktopBrowserAuth) {
      void signInBrowserAuth(draftComplete);
      return;
    }
    void submitBrowser();
  }, [canDesktopBrowserAuth, directReady, draftComplete, signInBrowserAuth, submitBrowser, submitDirect]);

  return {
    draft, statusLoading, records, recordsSyncing, recordsRemoving, refreshStatus, syncRecords,
    removeRecords, setSelectedAgentId, busy, error,
    analysisError, notice, submitSuccess, fallbackResult, setFallbackResult, submitFailed,
    channel, directReady, canDesktopBrowserAuth, draftComplete, version, osName, readyAgents,
    selectedAgent, patchDraft, handlePrimaryAction, submitBrowser, startAnalysis, adoptAnalysis,
    statusHint, statusAction,
  };
}

export function FeedbackView({
  agents,
  initialDraft,
  onConsumeInitialDraft,
  onOpenTopic,
  onOpenMemberSettings,
  onCreateAnalysisTopic,
}: FeedbackViewProps) {
  const c = useFeedbackController({ agents, initialDraft, onConsumeInitialDraft, onOpenTopic, onCreateAnalysisTopic });

  return (
    <div className="settings-body feedback-body">
      <div className="inset-group feedback-card">
        <FeedbackFormFields
          draft={c.draft} inputLocked={Boolean(c.busy)} hasVersion={Boolean(c.version)} hasOS={Boolean(c.osName)}
          version={c.version} osName={c.osName} statusLoading={c.statusLoading} patchDraft={c.patchDraft}
        />
        <FeedbackLinkedTopicBanner
          draft={c.draft} busy={c.busy} notice={c.notice} onOpenTopic={onOpenTopic}
          onAdoptAnalysis={() => void c.adoptAnalysis()}
          onUnlink={() => c.patchDraft({ analysisTopicId: "", analysisTopicTitle: "", adoptedMessageId: "" })}
        />
        <FeedbackSubmitControls
          busy={c.busy} statusLoading={c.statusLoading} directReady={c.directReady}
          canDesktopBrowserAuth={c.canDesktopBrowserAuth} draftComplete={c.draftComplete}
          channel={c.channel} statusHint={c.statusHint} statusAction={c.statusAction}
          notice={c.notice} hasLinkedTopic={Boolean(c.draft.analysisTopicId)}
          onPrimaryAction={c.handlePrimaryAction}
          onSubmitBrowser={() => void c.submitBrowser()}
          onRefresh={() => void c.refreshStatus(true)}
        />
        <FeedbackResultBanners
          error={c.error} submitFailed={c.submitFailed} ghReady={c.directReady || c.canDesktopBrowserAuth}
          provider={c.channel.provider} isGitHub={c.channel.isGitHub}
          submitSuccess={c.submitSuccess} fallbackResult={c.fallbackResult}
          onSubmitBrowser={() => void c.submitBrowser()}
          onRetryFallbackOpen={async () => {
            if (!c.fallbackResult) return;
            const openOk = await openExternalLink(c.fallbackResult.url, { silent: true }).catch(() => false);
            c.setFallbackResult((prev) => (prev ? { ...prev, openOk } : prev));
          }}
          onRetryFallbackCopy={async () => {
            if (!c.fallbackResult) return;
            const copyOk = await writeTextToClipboard(c.fallbackResult.markdown);
            c.setFallbackResult((prev) => (prev ? { ...prev, copyOk } : prev));
          }}
        />
      </div>

      <FeedbackAnalysisCard
        readyAgents={c.readyAgents} selectedAgent={c.selectedAgent} busy={c.busy}
        statusLoading={c.statusLoading} analysisError={c.analysisError}
        onSelectAgent={c.setSelectedAgentId} onStartAnalysis={() => void c.startAnalysis()}
        onOpenMemberSettings={onOpenMemberSettings}
      />
      <FeedbackRecordsCard
        records={c.records}
        isGitHub={c.channel.isGitHub}
        syncing={c.recordsSyncing}
        removing={c.recordsRemoving}
        onOpenTopic={onOpenTopic}
        onSync={() => void c.syncRecords(true)}
        onRemoveRecord={(url) => void c.removeRecords({ url })}
        onClearClosed={() => void c.removeRecords({ closedOnly: true })}
      />
    </div>
  );
}
