import { AlertTriangle, Check, CheckSquare, Pencil, ShieldCheck, X } from "lucide-react";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { Agent, Approval, ApprovalResolveBody, ApprovalResolveDecision, WorkCardRef } from "../lib/api";
import {
  DECISION_NOTE_MAX_RUNES,
  EVOLUTION_APPLY_ACTION,
  appendReplacementRequest,
  buildDecisionSkipSubmission,
  approvalWorks,
  classifyApprovalState,
  classifyApprovalRisk,
  partitionApprovalPreview,
  stripLegacyRecSuffix,
  useApprovalAttention,
  clearApprovalDraft,
  resolveApprovalDraftKey,
  resolveDecisionForm,
  resolvePickedOptionId,
  useApprovalDraft,
} from "../lib/approvalCard";

type ApprovalState = ReturnType<typeof classifyApprovalState>;
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { ApprovalPreview, ApprovalPreviewRows, ApprovalRiskBanner, ApprovalWorks, InboxFeedback } from "./ApprovalWorks";
import { FeedbackDraftFooter, localizeFeedbackDraftPreview } from "./FeedbackDraftApproval";
import { EvolutionApprovalFooter } from "./EvolutionDetailModal";
import { FEEDBACK_DRAFT_ACTION } from "../lib/feedback";
import type { OpenWork } from "../ui/MessageWorkCard";
import "./InlineApprovalCard.css";

// Inbox cards can belong to another topic, even on the active host.
type Props = (
  | { hostId: string; hostName?: string; onFillComposer?: never }
  | { hostId?: never; hostName?: never; onFillComposer?: (text: string) => void }
) & {
  onOpenWork?: OpenWork;
  approval: Approval;
  agents: Agent[];
  onResolve: (
    approvalId: string,
    body: ApprovalResolveBody,
  ) => Promise<Approval | void>;
};

type SubmittingAction = ApprovalResolveDecision | null;

export function InlineApprovalCard(props: Props) {
  return <ApprovalCard key={`${props.hostId ?? ""}:${props.approval.id}`} {...props} />;
}

function ApprovalStatusChip({
  approval,
  approvalState,
  label,
}: {
  approval: Approval;
  approvalState: ApprovalState;
  label: string;
}) {
  const { L } = useI18n();
  if (approvalState === "approved") {
    if (approval.execStatus === "failed") {
      return (
        <span className="inline-apr-chip is-failed">
          <X size={11} /> {L("已批准 · 执行失败", "Approved · Failed")}
        </span>
      );
    }
    return (
      <span className="inline-apr-chip is-approved">
        <Check size={11} />{" "}
        {approval.kind === "decision" ? L("已拍板", "Decided") : L("已批准", "Approved")}
      </span>
    );
  }
  if (approvalState === "custom_reply") {
    return (
      <span className="inline-apr-chip is-approved">
        <Check size={11} /> {L("已回复", "Responded")}
      </span>
    );
  }
  if (approvalState === "skipped") {
    return <span className="inline-apr-chip is-rejected">{L("已跳过", "Skipped")}</span>;
  }
  if (approvalState === "rejected") {
    if (approval.actionType === FEEDBACK_DRAFT_ACTION) {
      return <span className="inline-apr-chip is-rejected">{L("已跳过", "Skipped")}</span>;
    }
    return (
      <span className="inline-apr-chip is-rejected">
        <X size={11} /> {L("已拒绝", "Rejected")}
      </span>
    );
  }
  if (approvalState === "auto_updated") return <span className="inline-apr-chip is-approved"><Check size={11} /> {L("自动更新", "Auto-updated")}</span>;
  if (approvalState === "undone") return <span className="inline-apr-chip is-rejected">{L("已撤回", "Undone")}</span>;
  if (approvalState === "canceled") return <span className="inline-apr-chip is-rejected">{L("已撤回", "Canceled")}</span>;
  if (classifyApprovalRisk(approval)) return <span className="inline-apr-chip is-risk"><AlertTriangle size={12} />{L("有风险", "Risk")}</span>;
  if (approval.kind === "decision") {
    return (
      <span className="inline-apr-chip is-decision">
        <CheckSquare size={11} /> {label}
      </span>
    );
  }
  return (
    <span className="inline-apr-chip is-action">
      <ShieldCheck size={11} /> {label}
    </span>
  );
}

function ApprovalDecisionNoteBox({
  picked,
  customNote,
  setCustomNote,
  setPickedOptId,
  excess,
  submitting,
  noteRef,
  onSubmitDecision,
}: {
  picked: NonNullable<Approval["options"]>[number] | undefined;
  customNote: string;
  setCustomNote: (note: string) => void;
  setPickedOptId: (id: string) => void;
  excess: number;
  submitting: boolean;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  onSubmitDecision: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className={`inline-apr-note-box${excess > 0 ? " is-over" : ""}`}>
      {picked && (
        <div className="inline-apr-note-ctx">
          <span className="inline-apr-note-ctx-opt">
            {L(`附意见至「${stripLegacyRecSuffix(picked.label)}」`, `Comment on “${stripLegacyRecSuffix(picked.label)}”`)}
          </span>
          <button
            type="button"
            className="inline-apr-link-btn"
            disabled={submitting}
            onClick={() => setPickedOptId("")}
          >
            {L("取消选择", "Clear selection")}
          </button>
        </div>
      )}
      <label className="inline-apr-note-row">
        <Pencil className="inline-apr-note-ico" size={13} />
        <textarea
          ref={noteRef}
          rows={1}
          className="inline-apr-note-input"
          aria-label={L("补充意见或直接回复", "Comment or reply")}
          aria-invalid={excess > 0}
          value={customNote}
          onChange={(e) => setCustomNote(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSubmitDecision();
            }
          }}
          placeholder={
            picked
              ? L("补充意见（可选）", "Optional comment")
              : L("直接回复，也可以先选方案", "Reply directly or pick an option first")
          }
          disabled={submitting}
        />
      </label>
    </div>
  );
}

interface ApprovalDecisionOptionsProps {
  approval: Approval;
  isPending: boolean;
  submitting: boolean;
  pickedOptId: string;
  setPickedOptId: (id: string) => void;
  customNote: string;
  setCustomNote: (note: string) => void;
  picked: NonNullable<Approval["options"]>[number] | undefined;
  excess: number;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  onSubmitDecision: () => void;
}

function ApprovalDecisionOptions({
  approval,
  isPending,
  submitting,
  pickedOptId,
  setPickedOptId,
  customNote,
  setCustomNote,
  picked,
  excess,
  noteRef,
  onSubmitDecision,
}: ApprovalDecisionOptionsProps) {
  const { L } = useI18n();
  const options = approval.options ?? [];
  if (approval.kind !== "decision" || (options.length === 0 && !(isPending && approval.allowNote))) {
    return null;
  }

  return (
    <div className="inline-apr-opts">
      {options.map((opt) => {
        const isPicked = isPending ? pickedOptId === opt.id : approval.chosenOption === opt.label;
        return (
          <button
            key={opt.id}
            type="button"
            className={`inline-apr-opt${isPicked ? " is-picked" : ""}`}
            disabled={!isPending || submitting}
            aria-pressed={isPicked}
            onClick={() => setPickedOptId(approval.allowNote && isPicked ? "" : opt.id)}
          >
            <span className="inline-apr-radio" aria-hidden="true" />
            <span>
              <div className="inline-apr-opt-label">
                {stripLegacyRecSuffix(opt.label)}
                {opt.recommended && !classifyApprovalRisk(approval) && (
                  <small className="inline-apr-rec">{L("推荐", "Recommended")}</small>
                )}
              </div>
              {opt.description && <div className="inline-apr-opt-desc">{opt.description}</div>}
            </span>
          </button>
        );
      })}
      {isPending && approval.allowNote && (
        <ApprovalDecisionNoteBox
          picked={picked}
          customNote={customNote}
          setCustomNote={setCustomNote}
          setPickedOptId={setPickedOptId}
          excess={excess}
          submitting={submitting}
          noteRef={noteRef}
          onSubmitDecision={onSubmitDecision}
        />
      )}
    </div>
  );
}

function ApprovalDecisionFooter({
  count,
  excess,
  customNote,
  picked,
  canSubmit,
  submitting,
  submittingAction,
  onSkip,
  onSubmit,
}: {
  count: number;
  excess: number;
  customNote: string;
  picked: NonNullable<Approval["options"]>[number] | undefined;
  canSubmit: boolean;
  submitting: boolean;
  submittingAction: SubmittingAction;
  onSkip: () => void;
  onSubmit: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inline-apr-foot">
      <span className={`inline-apr-gate-hint${excess > 0 ? " is-over" : ""}`} aria-live="polite">
        {excess > 0
          ? L(`已超出 ${excess} 字（上限 500 字）`, `${excess} over the 500 character limit`)
          : count > 0 && L("跳过不发送草稿", "Skipping discards the draft")}
        {excess >= -50 && excess <= 0 && ` · ${count}/${DECISION_NOTE_MAX_RUNES}`}
      </span>
      <div className="inline-apr-btns">
        <button
          type="button"
          className="btn"
          disabled={submitting}
          title={
            customNote.trim()
              ? L("跳过本次拍板，不发送已输入内容", "Skip this decision without sending your draft")
              : L("跳过本次拍板，关闭待办", "Skip this decision and dismiss pending item")
          }
          onClick={onSkip}
        >
          <span>{submittingAction === "skip" ? L("跳过中…", "Skipping…") : L("跳过", "Skip")}</span>
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={submitting || !canSubmit}
          onClick={onSubmit}
        >
          <Check size={13} />
          <span>
            {submittingAction === "choose" || submittingAction === "steer"
              ? L("提交中…", "Submitting…")
              : picked
                ? count
                  ? L("提交方案和意见", "Submit with comment")
                  : L("提交方案", "Submit choice")
                : count
                  ? L("发送回复", "Send reply")
                  : L("提交", "Submit")}
          </span>
        </button>
      </div>
    </div>
  );
}

function ApprovalActionFooter({
  targetName,
  submitting,
  submittingAction,
  rejectOpen,
  setRejectOpen,
  rejectReason,
  setRejectReason,
  onRunResolve,
}: {
  targetName: string;
  submitting: boolean;
  submittingAction: SubmittingAction;
  rejectOpen: boolean;
  setRejectOpen: (open: boolean) => void;
  rejectReason: string;
  setRejectReason: (reason: string) => void;
  onRunResolve: (body: { decision: ApprovalResolveDecision; reason?: string }) => void;
}) {
  const { L } = useI18n();
  const rejectInputRef = useRef<HTMLInputElement>(null);
  const focusRejectRef = useRef(false);

  useEffect(() => {
    if (!rejectOpen || !focusRejectRef.current) return;
    focusRejectRef.current = false;
    rejectInputRef.current?.focus();
  }, [rejectOpen]);

  return (
    <>
      {rejectOpen && (
        <div className="inline-apr-input-row">
          <input
            ref={rejectInputRef}
            type="text"
            className="inline-apr-input"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                onRunResolve({ decision: "reject", reason: rejectReason });
              } else if (e.key === "Escape") {
                setRejectOpen(false);
              }
            }}
            placeholder={L(
              `写一句拒绝理由（可选，会回传给${targetName}）`,
              `Optional reason for rejecting (sent to ${targetName})`,
            )}
            disabled={submitting}
          />
          <button
            type="button"
            className="btn danger"
            disabled={submitting}
            onClick={() => onRunResolve({ decision: "reject", reason: rejectReason })}
          >
            {L("确认拒绝", "Reject")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={submitting}
            onClick={() => setRejectOpen(false)}
          >
            {L("取消", "Cancel")}
          </button>
        </div>
      )}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">
          {L("服务端门禁 · 批准前不产生副作用", "Server-gated · No side effects until approved")}
        </span>
        <div className="inline-apr-btns">
          {!rejectOpen && (
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => {
                focusRejectRef.current = true;
                setRejectOpen(true);
              }}
            >
              {L("拒绝", "Reject")}
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={submitting}
            onClick={() => onRunResolve({ decision: "approve" })}
          >
            <Check size={13} />
            <span>
              {submittingAction === "approve" ? L("执行中…", "Running…") : L("批准并执行", "Approve & run")}
            </span>
          </button>
        </div>
      </div>
    </>
  );
}

function ApprovalSettledSummary({
  approval,
  approvalState,
}: {
  approval: Approval;
  approvalState: ApprovalState;
}) {
  const { L } = useI18n();
  const hasCustomReply = approvalState === "custom_reply";
  return (
    <div className="inline-apr-settled">
      <div className="inline-apr-settled-main">
        {approvalState === "approved"
          ? approval.chosenOption
            ? L(`已拍板：${approval.chosenOption}`, `Decided: ${approval.chosenOption}`)
            : approval.execStatus === "failed"
              ? L("已批准 · 执行失败", "Approved · Execution failed")
              : L("已批准", "Approved")
          : approvalState === "auto_updated"
            ? L("已自动更新", "Auto-updated")
            : approvalState === "undone"
              ? L("已撤回", "Undone")
              : approvalState === "custom_reply"
            ? L("自定义回复", "Custom response")
            : approvalState === "skipped"
              ? L("已跳过", "Skipped")
              : approvalState === "rejected"
                ? L("已拒绝", "Rejected")
                : L("已撤回", "Canceled")}
      </div>
      {approval.execStatus === "succeeded" && approval.execSummary && (
        <div className="inline-apr-settled-sub">{approval.execSummary}</div>
      )}
      {approval.execStatus === "failed" && (
        <div className="inline-apr-settled-err">
          {approval.execError
            ? L(`执行失败：${approval.execError}`, `Execution failed: ${approval.execError}`)
            : L("执行失败", "Execution failed")}
        </div>
      )}
      {approval.decisionReason && (
        <div className="inline-apr-settled-sub">
          {hasCustomReply
            ? approval.decisionReason
            : approval.kind === "decision"
              ? L(`附言：${approval.decisionReason}`, `Note: ${approval.decisionReason}`)
              : L(`理由：${approval.decisionReason}`, `Reason: ${approval.decisionReason}`)}
        </div>
      )}
    </div>
  );
}

function useApprovalCardController({
  approval,
  agents,
  onResolve,
  hostId,
}: Pick<Props, "approval" | "agents" | "onResolve"> & { hostId?: string }) {
  const { L } = useI18n();
  const attention = useApprovalAttention(approval.status === "pending");
  const [preview, setPreview] = useState<WorkCardRef | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const agent = useMemo(
    () => (approval.agentId ? agents.find((a) => a.id === approval.agentId) : undefined),
    [agents, approval.agentId],
  );
  const draftKey = resolveApprovalDraftKey(approval.id, hostId);
  const { draft, update: updateDraft, clear: clearDraft } = useApprovalDraft(draftKey);
  const pickedOptId = resolvePickedOptionId(approval, draft?.pickedOptId);
  const customNote = draft?.customNote ?? "";
  const rejectOpen = draft?.rejectOpen ?? false;
  const rejectReason = draft?.rejectReason ?? "";
  const setPickedOptId = (id: string) => updateDraft((prev) => ({ ...prev, pickedOptId: id }));
  const setCustomNote = (note: string) => updateDraft((prev) => ({ ...prev, customNote: note }));
  const setRejectOpen = (open: boolean) => updateDraft((prev) => ({ ...prev, rejectOpen: open }));
  const setRejectReason = (reason: string) => updateDraft((prev) => ({ ...prev, rejectReason: reason }));
  const [submittingAction, setSubmittingAction] = useState<SubmittingAction>(null);
  const [errMsg, setErrMsg] = useState("");
  const feedback = useContext(InboxFeedback);

  useEffect(() => {
    if (approval.status !== "pending" && draftKey) {
      clearApprovalDraft(draftKey);
    }
  }, [approval.status, draftKey]);

  useLayoutEffect(() => {
    const el = noteRef.current;
    if (!el) return;
    if (!customNote) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [customNote]);

  const requestReplacement = (item: WorkCardRef) => {
    const name = item.title + " v" + item.version;
    const line = L("请补发《" + name + "》", "Please resend " + name);
    updateDraft((prev) => ({
      ...prev,
      pickedOptId: "",
      customNote: appendReplacementRequest(prev?.customNote ?? "", line),
    }));
    setPreview(null);
    requestAnimationFrame(() => noteRef.current?.focus());
  };

  useEffect(() => {
    if (feedback?.approvalId === approval.id) {
      requestReplacement(feedback.item);
      feedback.consume();
    }
  }, [feedback, approval.id]);

  const submitting = submittingAction !== null;
  const runResolve = async (
    body: ApprovalResolveBody,
  ): Promise<{ ok: boolean; approval?: Approval }> => {
    if (submitting) return { ok: false };
    setSubmittingAction(body.decision);
    setErrMsg("");
    try {
      const settled = await onResolve(approval.id, { ...body, attention: attention.sample() });
      clearDraft();
      return { ok: true, approval: settled ?? undefined };
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      return { ok: false };
    } finally {
      setSubmittingAction(null);
    }
  };

  return {
    agent, attention,
    preview,
    setPreview,
    noteRef,
    pickedOptId,
    setPickedOptId,
    customNote,
    setCustomNote,
    rejectOpen,
    setRejectOpen,
    rejectReason,
    setRejectReason,
    submittingAction,
    submitting,
    errMsg,
    requestReplacement,
    runResolve,
  };
}

function ApprovalCardFooter({
  approval,
  approvalState,
  isPending,
  targetName,
  decisionForm,
  excess,
  ctrl,
  isRemoteHost,
  hostId,
  hostName,
  onSubmitDecision,
}: {
  approval: Approval;
  approvalState: ApprovalState;
  isPending: boolean;
  targetName: string;
  decisionForm: ReturnType<typeof resolveDecisionForm>;
  excess: number;
  ctrl: ReturnType<typeof useApprovalCardController>;
  isRemoteHost: boolean;
  hostId?: string;
  hostName?: string;
  onSubmitDecision: () => void;
}) {
  if (approval.actionType === FEEDBACK_DRAFT_ACTION) {
    return (
      <FeedbackDraftFooter
        approval={approval}
        isPending={isPending}
        approvalState={approvalState}
        isRemoteHost={isRemoteHost}
        submitting={ctrl.submitting}
        submittingAction={ctrl.submittingAction}
        onRunResolve={(body) => ctrl.runResolve(body)}
      />
    );
  }
  if (approval.actionType === EVOLUTION_APPLY_ACTION) {
    return (
      <EvolutionApprovalFooter
        approval={approval}
        isPending={isPending}
        isRemoteHost={isRemoteHost}
        hostId={hostId}
        hostName={hostName}
        submitting={ctrl.submitting}
        submittingAction={ctrl.submittingAction}
        settledSummary={<ApprovalSettledSummary approval={approval} approvalState={approvalState} />}
        onRunResolve={(body) => ctrl.runResolve(body)}
      />
    );
  }
  if (!isPending) {
    return <ApprovalSettledSummary approval={approval} approvalState={approvalState} />;
  }
  if (approval.kind === "decision") {
    return (
      <ApprovalDecisionFooter
        count={decisionForm.count}
        excess={excess}
        customNote={ctrl.customNote}
        picked={decisionForm.picked}
        canSubmit={decisionForm.canSubmit}
        submitting={ctrl.submitting}
        submittingAction={ctrl.submittingAction}
        onSkip={() => void ctrl.runResolve(buildDecisionSkipSubmission())}
        onSubmit={onSubmitDecision}
      />
    );
  }
  return (
    <ApprovalActionFooter
      targetName={targetName}
      submitting={ctrl.submitting}
      submittingAction={ctrl.submittingAction}
      rejectOpen={ctrl.rejectOpen}
      setRejectOpen={ctrl.setRejectOpen}
      rejectReason={ctrl.rejectReason}
      setRejectReason={ctrl.setRejectReason}
      onRunResolve={(body) => void ctrl.runResolve(body)}
    />
  );
}

function ApprovalCard({
  approval,
  agents,
  onResolve,
  hostId,
  hostName,
  onFillComposer,
  onOpenWork,
}: Props) {
  const { L } = useI18n();
  const ctrl = useApprovalCardController({ approval, agents, onResolve, hostId });
  const approvalState = classifyApprovalState(approval);
  const isPending = approvalState === "pending";
  const decisionForm = resolveDecisionForm({
    options: approval.options ?? [],
    allowNote: approval.allowNote,
    pickedOptId: ctrl.pickedOptId,
    customNote: ctrl.customNote,
  });
  const excess = decisionForm.count - DECISION_NOTE_MAX_RUNES;
  const label =
    approval.actionType === FEEDBACK_DRAFT_ACTION
      ? L("问题反馈", "Feedback")
      : approval.actionLabel ||
        (approval.kind === "decision" ? L("方案拍板", "Decision") : L("系统审批", "Approval"));
  const previewRows =
    approval.actionType === FEEDBACK_DRAFT_ACTION
      ? localizeFeedbackDraftPreview(approval, L)
      : (approval.preview ?? []);
  const { risks, rest } = partitionApprovalPreview(previewRows);
  const highlight = isPending && classifyApprovalRisk(approval);
  const targetName = ctrl.agent?.displayName || approval.agentName || L("成员", "member");

  const submitDecision = () => {
    if (!decisionForm.submission) return;
    void ctrl.runResolve(decisionForm.submission);
  };

  return (
    <div ref={ctrl.attention.card} className={highlight ? "inline-apr-card is-risk" : "inline-apr-card"} data-approval-id={approval.id}>
      <div className="inline-apr-head">
        <div className="inline-apr-head-left">
          {ctrl.agent && <AgentAvatar agent={ctrl.agent} size={AVATAR_SIZE.inline} />}
          <span className="inline-apr-title">{approval.title}</span>
        </div>
        <ApprovalStatusChip approval={approval} approvalState={approvalState} label={label} />
      </div>

      <ApprovalRiskBanner rows={risks} highlight={highlight} action={approval.actionType} />
      {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}
      <ApprovalWorks opened={ctrl.attention.opened}
        approval={approval}
        onOpen={(item) => {
          ctrl.attention.markOpened(item.workId);
          if (onOpenWork) onOpenWork(item.workId, item.version, item, approval.id);
          else ctrl.setPreview(item);
        }}
      />
      {ctrl.preview && (
        <ApprovalPreview
          item={ctrl.preview}
          agents={agents}
          hostId={hostId}
          hostName={hostName}
          onFillComposer={onFillComposer}
          onClose={() => ctrl.setPreview(null)}
          onFeedback={
            isPending && approval.allowNote ? () => ctrl.requestReplacement(ctrl.preview!) : undefined
          }
        />
      )}

      <ApprovalPreviewRows rows={rest} />

      <ApprovalDecisionOptions
        approval={approval}
        isPending={isPending}
        submitting={ctrl.submitting}
        pickedOptId={ctrl.pickedOptId}
        setPickedOptId={ctrl.setPickedOptId}
        customNote={ctrl.customNote}
        setCustomNote={ctrl.setCustomNote}
        picked={decisionForm.picked}
        excess={excess}
        noteRef={ctrl.noteRef}
        onSubmitDecision={submitDecision}
      />

      {highlight && !ctrl.attention.opened.length && approvalWorks(approval).length > 0 && (
        <span className="inline-apr-gate-hint">{L("还没打开附带作品", "Attached work not opened yet")}</span>
      )}
      <ApprovalCardFooter
        approval={approval}
        approvalState={approvalState}
        isPending={isPending}
        targetName={targetName}
        decisionForm={decisionForm}
        excess={excess}
        ctrl={ctrl}
        isRemoteHost={Boolean(hostId)}
        hostId={hostId}
        hostName={hostName}
        onSubmitDecision={submitDecision}
      />

      {ctrl.errMsg && <div className="inline-apr-settled-err">{ctrl.errMsg}</div>}
    </div>
  );
}
