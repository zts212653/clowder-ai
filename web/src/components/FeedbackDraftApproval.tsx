import { AlertTriangle, ArrowUpRight } from "lucide-react";
import { createContext, useContext, useState } from "react";
import { api, type Approval } from "../lib/api";
import {
  hasNonEmptyFeedbackDraft,
  isSameFeedbackDraft,
  loadFeedbackDraft,
  type FeedbackDraft,
  type FeedbackType,
} from "../lib/feedback";
import { useI18n } from "../lib/i18n";

export interface FeedbackDraftOpener {
  openPrefill: (draft: FeedbackDraft) => void;
  openFeedbackTab: () => void;
}

export const FeedbackDraftOpenerContext = createContext<FeedbackDraftOpener | null>(null);

interface ConflictState {
  existing: FeedbackDraft;
  incoming: FeedbackDraft;
  shouldResolve: boolean;
}

function normalizeFeedbackTypeLocal(raw: string): FeedbackType {
  if (raw === "feature" || raw === "ux") return raw;
  return "bug";
}

export function localizeFeedbackDraftPreview(
  approval: Approval,
  L: (zh: string, en: string) => string,
): NonNullable<Approval["preview"]> {
  let typeCode: FeedbackType = "bug";
  try {
    const parsed = approval.payloadJson ? (JSON.parse(approval.payloadJson) as { type?: string }) : {};
    typeCode = normalizeFeedbackTypeLocal(parsed.type ?? "bug");
  } catch {
    // keep default bug label
  }
  const typeLabel =
    typeCode === "feature"
      ? L("功能建议", "Feature request")
      : typeCode === "ux"
        ? L("体验问题", "UX issue")
        : "Bug";
  return [
    { label: L("类型", "Type"), value: typeLabel },
    {
      label: L("隐私", "Privacy"),
      value: L(
        "已脱敏本地路径与凭证；点击检查并提交后可在反馈窗口审阅修改",
        "Local paths and credentials redacted; review and edit in Feedback before submitting",
      ),
    },
  ];
}

function FeedbackDraftConflictBanner({
  conflict,
  busy,
  onKeep,
  onReplace,
  onCancel,
}: {
  conflict: ConflictState;
  busy: boolean;
  onKeep: () => void;
  onReplace: () => void;
  onCancel: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inline-apr-conflict" role="alert">
      <div className="inline-apr-settled-main">
        <AlertTriangle size={13} />
        {L("检测到反馈窗口已有未提交的旧草稿", "Found an unsent draft in Feedback")}
      </div>
      <div className="inline-apr-settled-sub">
        {conflict.shouldResolve
          ? L(
              "请选择如何处理旧草稿；选择保留旧草稿不会覆盖内容，也不会结束本确认卡。",
              "Choose whether to replace or keep the existing draft. Keeping it leaves this card pending.",
            )
          : L(
              "请选择保留当前未提交的旧草稿，或用这条历史草稿覆盖并打开。",
              "Choose whether to keep your current unsent draft or replace it with this draft.",
            )}
      </div>
      <div className="inline-apr-conflict-btns">
        <button type="button" className="btn" disabled={busy} onClick={onKeep}>
          {L("保留旧草稿并打开", "Keep existing draft")}
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={onReplace}>
          {L("用本次分析覆盖并打开", "Replace with this draft")}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {L("取消", "Cancel")}
        </button>
      </div>
    </div>
  );
}

function FeedbackDraftSettled({
  approvalState,
  canOpen,
  busy,
  loadingDraft,
  fetchErr,
  renderConflict,
  onOpenFeedbackTab,
  onOpenSkipped,
}: {
  approvalState: string;
  canOpen: boolean;
  busy: boolean;
  loadingDraft: boolean;
  fetchErr: string;
  renderConflict: React.ReactNode;
  onOpenFeedbackTab: () => void;
  onOpenSkipped: () => void;
}) {
  const { L } = useI18n();
  if (approvalState === "approved") {
    return (
      <div className="inline-apr-settled">
        <div className="inline-apr-settled-main">
          {L("已转入问题反馈", "Moved to Feedback")}
          {canOpen && (
            <button type="button" className="inline-apr-link-btn" onClick={onOpenFeedbackTab}>
              {L("再次打开反馈窗", "Open Feedback")}
            </button>
          )}
        </div>
        <div className="inline-apr-settled-sub">
          {L(
            "请在「设置 → 问题反馈」审阅脱敏内容后提交，提交记录会同步显示在反馈历史中。",
            "Review and submit in Settings → Feedback; submitted issues appear in Feedback history.",
          )}
        </div>
      </div>
    );
  }
  if (approvalState === "rejected" || approvalState === "skipped") {
    return (
      <>
        {renderConflict}
        <div className="inline-apr-settled">
          <div className="inline-apr-settled-main">
            {L("已跳过", "Skipped")}
            {canOpen && (
              <button type="button" className="inline-apr-link-btn" disabled={busy} onClick={onOpenSkipped}>
                {loadingDraft ? L("读取中…", "Loading…") : L("仍要打开反馈窗", "Open feedback anyway")}
              </button>
            )}
          </div>
          <div className="inline-apr-settled-sub">
            {L("本话题不再重复弹出问题反馈确认卡。", "This topic won't prompt for feedback again.")}
          </div>
        </div>
        {fetchErr && <div className="inline-apr-settled-err">{fetchErr}</div>}
      </>
    );
  }
  return (
    <div className="inline-apr-settled">
      <div className="inline-apr-settled-main">{L("已撤回", "Canceled")}</div>
    </div>
  );
}

export function FeedbackDraftFooter({
  approval,
  isPending,
  approvalState,
  isRemoteHost,
  submitting,
  submittingAction,
  onRunResolve,
}: {
  approval: Approval;
  isPending: boolean;
  approvalState: string;
  isRemoteHost: boolean;
  submitting: boolean;
  submittingAction: string | null;
  onRunResolve: (body: {
    decision: "approve" | "reject" | "choose";
    reason?: string;
  }) => Promise<{ ok: boolean; approval?: Approval }>;
}) {
  const { L } = useI18n();
  const opener = useContext(FeedbackDraftOpenerContext);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [fetchErr, setFetchErr] = useState("");
  const [conflict, setConflict] = useState<ConflictState | null>(null);

  const canOpen = Boolean(opener) && !isRemoteHost;
  const busy = submitting || loadingDraft;

  const fetchFullDraft = async (): Promise<FeedbackDraft | null> => {
    setLoadingDraft(true);
    setFetchErr("");
    try {
      const data = await api.getFeedbackDraft(approval.id);
      const description = (data.description ?? "").trim();
      if (!description) {
        setFetchErr(L("未能读取完整反馈正文，请重试。", "Failed to load the full feedback draft. Please retry."));
        return null;
      }
      return {
        type: normalizeFeedbackTypeLocal(data.type),
        title: (data.title ?? approval.title).trim(),
        description,
        includeVersion: true,
        includeOS: true,
        analysisTopicId: approval.topicId || "",
        analysisTopicTitle: approval.topicTitle || "",
        adoptedMessageId: "",
      };
    } catch (e) {
      setFetchErr(
        e instanceof Error && e.message
          ? e.message
          : L("读取反馈草稿失败，请重试。", "Failed to load feedback draft. Please retry."),
      );
      return null;
    } finally {
      setLoadingDraft(false);
    }
  };

  const approveAndOpen = async (draft: FeedbackDraft) => {
    const res = await onRunResolve({ decision: "approve" });
    if (!res.ok) return;
    setConflict(null);
    if (res.approval && res.approval.status !== "approved") return;
    opener?.openPrefill(draft);
  };

  const handleOpenWithConflictCheck = async (shouldResolve: boolean) => {
    if (!canOpen || busy) return;
    const incoming = await fetchFullDraft();
    if (!incoming) return;
    const existing = loadFeedbackDraft();
    if (hasNonEmptyFeedbackDraft(existing) && !isSameFeedbackDraft(existing, incoming)) {
      setConflict({ existing, incoming, shouldResolve });
      return;
    }
    if (shouldResolve) await approveAndOpen(incoming);
    else {
      setConflict(null);
      opener?.openPrefill(incoming);
    }
  };

  const renderConflict = conflict ? (
    <FeedbackDraftConflictBanner
      conflict={conflict}
      busy={busy}
      onKeep={() => {
        const existing = conflict.existing;
        setConflict(null);
        opener?.openPrefill(existing);
      }}
      onReplace={() => {
        if (conflict.shouldResolve) void approveAndOpen(conflict.incoming);
        else {
          const incoming = conflict.incoming;
          setConflict(null);
          opener?.openPrefill(incoming);
        }
      }}
      onCancel={() => setConflict(null)}
    />
  ) : null;

  if (!isPending) {
    return (
      <FeedbackDraftSettled
        approvalState={approvalState}
        canOpen={canOpen}
        busy={busy}
        loadingDraft={loadingDraft}
        fetchErr={fetchErr}
        renderConflict={renderConflict}
        onOpenFeedbackTab={() => opener?.openFeedbackTab()}
        onOpenSkipped={() => void handleOpenWithConflictCheck(false)}
      />
    );
  }

  const gateHint = isRemoteHost
    ? L("仅限本机操作与打开反馈窗口", "Available on localhost only")
    : !opener
      ? L("请在本机桌面端打开反馈窗口提交", "Open on desktop localhost to review and submit")
      : L("仅预填到「设置 → 问题反馈」，不会自动发往公网", "Prefills Settings → Feedback only; never auto-submits");

  return (
    <>
      {renderConflict}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">{gateHint}</span>
        <div className="inline-apr-btns">
          <button
            type="button"
            className="btn"
            disabled={busy || isRemoteHost}
            onClick={() => void onRunResolve({ decision: "reject", reason: "" })}
          >
            {submittingAction === "reject" ? L("处理中…", "Skipping…") : L("暂不提交", "Not now")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !canOpen}
            onClick={() => void handleOpenWithConflictCheck(true)}
          >
            <span>
              {loadingDraft
                ? L("读取中…", "Loading…")
                : submittingAction === "approve"
                  ? L("打开中…", "Opening…")
                  : L("检查并提交", "Review & submit")}
            </span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>
      {fetchErr && <div className="inline-apr-settled-err">{fetchErr}</div>}
    </>
  );
}
