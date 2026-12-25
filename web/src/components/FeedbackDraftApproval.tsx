import { AlertTriangle, ArrowUpRight } from "lucide-react";
import { createContext, useContext, useMemo, useState } from "react";
import type { Approval } from "../lib/api";
import {
  hasNonEmptyFeedbackDraft,
  isSameFeedbackDraft,
  loadFeedbackDraft,
  parseFeedbackDraftPayload,
  type FeedbackDraft,
} from "../lib/feedback";
import { useI18n } from "../lib/i18n";

export const FeedbackDraftOpenerContext = createContext<((draft: FeedbackDraft) => void) | null>(
  null,
);

function buildIncomingFeedbackDraft(approval: Approval): FeedbackDraft {
  const parsed = parseFeedbackDraftPayload(approval.payloadJson);
  return {
    type: parsed?.type ?? "bug",
    title: parsed?.title ?? approval.title,
    description: parsed?.description ?? approval.summary,
    includeVersion: true,
    includeOS: true,
    analysisTopicId: approval.topicId || "",
    analysisTopicTitle: approval.topicTitle || "",
    adoptedMessageId: "",
  };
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
  onRunResolve: (body: { decision: "approve" | "reject" | "choose"; reason?: string }) => Promise<boolean>;
}) {
  const { L } = useI18n();
  const openFeedbackDraft = useContext(FeedbackDraftOpenerContext);
  const [conflictDraft, setConflictDraft] = useState<FeedbackDraft | null>(null);
  const incoming = useMemo(() => buildIncomingFeedbackDraft(approval), [approval]);
  const canOpen = Boolean(openFeedbackDraft) && !isRemoteHost;

  const approveAndOpen = async () => {
    const ok = await onRunResolve({ decision: "approve" });
    if (!ok) return;
    setConflictDraft(null);
    openFeedbackDraft?.(incoming);
  };

  const handleInspectClick = () => {
    if (!canOpen || submitting) return;
    const existing = loadFeedbackDraft();
    if (hasNonEmptyFeedbackDraft(existing) && !isSameFeedbackDraft(existing, incoming)) {
      setConflictDraft(existing);
      return;
    }
    void approveAndOpen();
  };

  if (!isPending) {
    if (approvalState === "approved") {
      return (
        <div className="inline-apr-settled">
          <div className="inline-apr-settled-main">
            {L("已转入问题反馈", "Moved to Feedback")}
            {canOpen && (
              <button
                type="button"
                className="inline-apr-link-btn"
                onClick={() => openFeedbackDraft?.(incoming)}
              >
                {L("再次打开反馈窗", "Open feedback again")}
              </button>
            )}
          </div>
          <div className="inline-apr-settled-sub">
            {L(
              "请在「设置 → 问题反馈」审阅脱敏内容后提交，提交记录会同步显示在反馈历史中。",
              "Review the redacted draft in Settings → Feedback before submitting.",
            )}
          </div>
        </div>
      );
    }
    if (approvalState === "rejected" || approvalState === "skipped") {
      return (
        <div className="inline-apr-settled">
          <div className="inline-apr-settled-main">
            {L("已跳过 · 本话题不再重复弹出问题反馈", "Skipped · Won't prompt again in this topic")}
            {canOpen && (
              <button
                type="button"
                className="inline-apr-link-btn"
                onClick={() => openFeedbackDraft?.(incoming)}
              >
                {L("仍要打开反馈窗", "Open feedback anyway")}
              </button>
            )}
          </div>
        </div>
      );
    }
    return (
      <div className="inline-apr-settled">
        <div className="inline-apr-settled-main">{L("已撤回", "Canceled")}</div>
      </div>
    );
  }

  return (
    <>
      {conflictDraft && (
        <div className="inline-apr-settled" role="alert">
          <div className="inline-apr-settled-main">
            <AlertTriangle size={13} />
            {L("检测到反馈窗口已有未提交的旧草稿", "Found an unsent draft in Feedback")}
          </div>
          <div className="inline-apr-settled-sub">
            {L(
              "请选择如何处理旧草稿；选择保留旧草稿不会覆盖内容，也不会结束本确认卡。",
              "Choose whether to replace or keep the existing draft. Keeping it leaves this card pending.",
            )}
          </div>
          <div className="inline-apr-btns" style={{ marginLeft: 0, marginTop: 4 }}>
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => {
                setConflictDraft(null);
                openFeedbackDraft?.(conflictDraft);
              }}
            >
              {L("保留旧草稿并打开", "Keep existing draft")}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={submitting}
              onClick={() => void approveAndOpen()}
            >
              {L("用本次分析覆盖并打开", "Replace with this draft")}
            </button>
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => setConflictDraft(null)}
            >
              {L("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {isRemoteHost
            ? L("仅限本机打开反馈窗口提交", "Feedback window is only available on localhost")
            : L("仅预填到「设置 → 问题反馈」，不会自动发往公网", "Prefills Settings → Feedback only; never auto-submits")}
        </span>
        <div className="inline-apr-btns">
          <button
            type="button"
            className="btn"
            disabled={submitting}
            onClick={() => void onRunResolve({ decision: "reject", reason: "" })}
          >
            {submittingAction === "reject" ? L("处理中…", "Skipping…") : L("暂不提交", "Not now")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={submitting || !canOpen}
            onClick={handleInspectClick}
          >
            <span>
              {submittingAction === "approve" ? L("打开中…", "Opening…") : L("检查并提交", "Review & submit")}
            </span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>
    </>
  );
}
