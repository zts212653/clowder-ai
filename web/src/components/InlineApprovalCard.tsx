import { AlertTriangle, Check, RotateCcw, ShieldCheck, X } from "lucide-react";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Agent, Approval, ApprovalResolveBody, ApprovalResolveDecision, WorkCardRef } from "../lib/api";
import {
  DECISION_NOTE_MAX_RUNES,
  EVOLUTION_APPLY_ACTION,
  type ProfileRow,
  WINDOWS_ELEVATE_ACTION,
  appendReplacementRequest,
  classifyApprovalState,
  classifyApprovalRisk,
  isReopenableApproval,
  partitionApprovalPreview,
  useApprovalAttention,
  resolveApprovalDraftKey,
  resolveDecisionForm,
  resolvePickedOptionId,
  useApprovalDraft,
} from "../lib/approvalCard";

type ApprovalState = ReturnType<typeof classifyApprovalState>;
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { ApprovalActionFooterShell, ApprovalPreview, ApprovalPreviewRows, ApprovalRiskBanner, ApprovalWorks, InboxFeedback } from "./ApprovalWorks";
import { DecisionCardBody } from "./DecisionCardBody";
import { FeedbackDraftFooter, localizeFeedbackDraftPreview } from "./FeedbackDraftApproval";
import { ApiError } from "../lib/api";
import { EvolutionApprovalFooter, EvolutionDetailOpenerContext, profileFieldLabel } from "./EvolutionApprovalParts";
import { ElevateApprovalFooter } from "./ElevateApprovalFooter";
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

export function ProfileApprovalGroup({ rows, agents, onResolve, highlighted }: {
  highlighted?: string | null;
  rows: ProfileRow[];
  agents: ReadonlyMap<string, Agent>;
  onResolve: Props["onResolve"];
}) {
  const { L } = useI18n();
  const open = useContext(EvolutionDetailOpenerContext);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const ready = rows.filter(({ approval: a }) => a.status === "pending" && !errors[a.id]);
  const count = ready.reduce((n, row) => n + row.fields.length, 0);
  const run = async (selected: ProfileRow[], decision: "approve" | "reject") => {
    setBusy(true);
    try {
      for (const { approval } of selected) {
        try {
          await onResolve(approval.id, { decision });
        } catch (err) {
          const message = err instanceof ApiError && err.code === "profile_version_conflict"
            ? L("画像已变，请单独查看", "Profile changed. Review separately.")
            : err instanceof ApiError ? err.message : L("未收到回执，请查看改动核实结果", "No response. Review to verify the result.");
          setErrors(prev => ({ ...prev, [approval.id]: message }));
        }
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="inline-apr-card profile-round">
      <div className="inline-apr-foot">
        <strong className="inline-apr-title">{L("更新成员画像", "Update member profiles")}</strong>
        {ready.length > 1 && <button type="button" className="btn primary" disabled={busy} onClick={() => void run(ready, "approve")}>
          {L(`批准本轮 ${ready.length} 人 · ${count} 项`, `Approve ${ready.length} members · ${count} changes`)}
        </button>}
      </div>
      {rows.map(row => {
        const { approval: a, target, fields, version } = row;
        const agent = agents.get(target);
        const pending = a.status === "pending";
        const error = pending && errors[a.id];
        return (
          <div key={a.id} className={`inline-apr-foot${highlighted && highlighted === a.cardMessageId ? " is-jump-highlight" : ""}`}
            id={`msg-${a.cardMessageId}`} data-scroll-anchor={a.cardMessageId} data-approval-id={a.id}>
            <div className="inline-apr-head-left">
              {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.list} />}
              <div>
                <strong>{agent?.displayName || target}</strong>
                <span className="inline-apr-summary"> · {L(`${fields.length} 项`, `${fields.length} changes`)} · v{version}</span>
                <div className="inline-apr-summary">{fields.map(k => profileFieldLabel(k, L)).join(" · ")}</div>
                {error && <div role="alert" className="inline-apr-settled-err">{error}</div>}
              </div>
            </div>
            <div className="inline-apr-btns">
              <button type="button" className="btn" disabled={busy} onClick={() => open?.(a)}>{L("查看改动", "Review")}</button>
              {pending ? <>
                <button type="button" className="btn" disabled={busy} onClick={() => void run([row], "reject")}>{L("拒绝", "Reject")}</button>
                {!error && <button type="button" className={ready.length > 1 ? "btn" : "btn primary"} disabled={busy} onClick={() => void run([row], "approve")}>{L("批准", "Approve")}</button>}
              </> : <ApprovalStatusChip approval={a} approvalState={classifyApprovalState(a)} label={a.actionLabel ?? ""} />}
            </div>
          </div>
        );
      })}
    </section>
  );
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
      if (isReopenableApproval(approval)) {
        return (
          <span className="inline-apr-chip is-action" data-testid="apr-chip-reconfirm">
            <RotateCcw size={11} /> {L("待重新确认", "Needs re-confirm")}
          </span>
        );
      }
      return (
        <span className="inline-apr-chip is-failed">
          <X size={11} /> {L("已批准 · 执行失败", "Approved · Failed")}
        </span>
      );
    }
    return (
      <span className="inline-apr-chip is-approved">
        <Check size={11} /> {L("已批准", "Approved")}
      </span>
    );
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
  return (
    <span className="inline-apr-chip is-action">
      <ShieldCheck size={11} /> {label}
    </span>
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

  return (
    <ApprovalActionFooterShell
      targetName={targetName}
      hint={L("服务端门禁 · 批准前不产生副作用", "Server-gated · No side effects until approved")}
      rejectOpen={rejectOpen}
      setRejectOpen={setRejectOpen}
      rejectReason={rejectReason}
      setRejectReason={setRejectReason}
      submitting={submitting}
      onReject={() => onRunResolve({ decision: "reject", reason: rejectReason })}
    >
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
    </ApprovalActionFooterShell>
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
  const reopenable = isReopenableApproval(approval);
  return (
    <div className="inline-apr-settled">
      <div className="inline-apr-settled-main">
        {reopenable
          ? L("已批准 · 待重新确认", "Approved · Needs re-confirm")
          : approvalState === "approved"
            ? approval.execStatus === "failed"
              ? L("已批准 · 执行失败", "Approved · Execution failed")
              : L("已批准", "Approved")
            : approvalState === "auto_updated"
              ? L("已自动更新", "Auto-updated")
              : approvalState === "undone"
                ? L("已撤回", "Undone")
                : approvalState === "rejected"
                  ? L("已拒绝", "Rejected")
                  : L("已撤回", "Canceled")}
      </div>
      {approval.execStatus === "succeeded" && approval.execSummary && (
        <div className="inline-apr-settled-sub">{approval.execSummary}</div>
      )}
      {reopenable && (
        <div className="inline-apr-settled-sub" data-testid="apr-reconfirm-hint">
          {L("上次未能写入（起草基线已过期）。打开详情查看最新差异并重新确认。", "Not applied (draft baseline expired). Open details to review the latest diff and re-confirm.")}
        </div>
      )}
      {approval.execStatus === "failed" && !reopenable && (
        <div className="inline-apr-settled-err">
          {approval.execError
            ? L(`执行失败：${approval.execError}`, `Execution failed: ${approval.execError}`)
            : L("执行失败", "Execution failed")}
        </div>
      )}
      {approval.decisionReason && (
        <div className="inline-apr-settled-sub">
          {L(`理由：${approval.decisionReason}`, `Reason: ${approval.decisionReason}`)}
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
  const openEvolution = useContext(EvolutionDetailOpenerContext);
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
    if (approval.status !== "pending") {
      clearDraft();
    }
  }, [approval.status, clearDraft]);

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
      if (openEvolution && body.decision === "approve" && approval.actionType === EVOLUTION_APPLY_ACTION &&
          e instanceof ApiError && e.status === 409 && (e.data?.reopenable === true || e.code?.endsWith("_version_conflict"))) {
        openEvolution(approval, hostId ? { hostId } : undefined);
      } else {
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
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
  ctrl,
  isRemoteHost,
  isRestrictedRemote,
  hostId,
  hostName,
}: {
  approval: Approval;
  approvalState: ApprovalState;
  isPending: boolean;
  targetName: string;
  ctrl: ReturnType<typeof useApprovalCardController>;
  isRemoteHost: boolean;
  isRestrictedRemote: boolean;
  hostId?: string;
  hostName?: string;
}) {
  if (approval.actionType === FEEDBACK_DRAFT_ACTION) {
    return (
      <FeedbackDraftFooter
        approval={approval}
        isPending={isPending}
        approvalState={approvalState}
        isRemoteHost={isRestrictedRemote}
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
        isRemoteHost={isRestrictedRemote}
        hostId={hostId}
        hostName={hostName}
        submitting={ctrl.submitting}
        submittingAction={ctrl.submittingAction}
        settledSummary={<ApprovalSettledSummary approval={approval} approvalState={approvalState} />}
        onRunResolve={(body) => ctrl.runResolve(body)}
      />
    );
  }
  if (approval.actionType === WINDOWS_ELEVATE_ACTION) {
    return (
      <ElevateApprovalFooter
        approval={approval}
        isPending={isPending}
        isRemoteHost={isRemoteHost}
        targetName={targetName}
        submitting={ctrl.submitting}
        submittingAction={ctrl.submittingAction}
        rejectOpen={ctrl.rejectOpen}
        setRejectOpen={ctrl.setRejectOpen}
        rejectReason={ctrl.rejectReason}
        setRejectReason={ctrl.setRejectReason}
        settledSummary={<ApprovalSettledSummary approval={approval} approvalState={approvalState} />}
        onRunResolve={(body) => void ctrl.runResolve(body)}
      />
    );
  }
  if (!isPending) {
    return <ApprovalSettledSummary approval={approval} approvalState={approvalState} />;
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
  const isDecision = approval.kind === "decision";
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
      : approval.actionType === WINDOWS_ELEVATE_ACTION
        ? L("管理员提权", "Elevation")
        : approval.actionLabel ||
          (isDecision ? L("待拍板", "Pending") : L("系统审批", "Approval"));
  const previewRows =
    approval.actionType === FEEDBACK_DRAFT_ACTION
      ? localizeFeedbackDraftPreview(approval, L)
      : (approval.preview ?? []);
  const { risks, rest } = partitionApprovalPreview(previewRows);
  const highlight = isPending && !isDecision && classifyApprovalRisk(approval);
  const targetName = ctrl.agent?.displayName || approval.agentName || L("成员", "member");

  const submitDecision = () => {
    if (!decisionForm.submission) return;
    void ctrl.runResolve(decisionForm.submission);
  };

  const handleOpenWorkItem = (item: WorkCardRef) => {
    ctrl.attention.markOpened(item.workId);
    if (onOpenWork) onOpenWork(item.workId, item.version, item, approval.id);
    else ctrl.setPreview(item);
  };

  const cardClass = isDecision
    ? `inline-apr-card is-decision-card${!isPending ? " is-settled" : ""}`
    : highlight
      ? "inline-apr-card is-risk"
      : "inline-apr-card";

  return (
    <div ref={ctrl.attention.card} className={cardClass} data-approval-id={approval.id}>
      {isDecision ? (
        <DecisionCardBody
          approval={approval}
          agent={ctrl.agent}
          approvalState={approvalState}
          isPending={isPending}
          label={label}
          risks={risks}
          rest={rest}
          decisionForm={decisionForm}
          excess={excess}
          pickedOptId={ctrl.pickedOptId}
          setPickedOptId={ctrl.setPickedOptId}
          customNote={ctrl.customNote}
          setCustomNote={ctrl.setCustomNote}
          noteRef={ctrl.noteRef}
          openedWorks={ctrl.attention.opened}
          submitting={ctrl.submitting}
          submittingAction={ctrl.submittingAction}
          onOpenWorkItem={handleOpenWorkItem}
          onSubmitDecision={submitDecision}
          onRunResolve={ctrl.runResolve}
        />
      ) : (
        <>
          <div className="inline-apr-head">
            <div className="inline-apr-head-left">
              {ctrl.agent && <AgentAvatar agent={ctrl.agent} size={AVATAR_SIZE.inline} />}
              <span className="inline-apr-title">{approval.title}</span>
            </div>
            <ApprovalStatusChip approval={approval} approvalState={approvalState} label={label} />
          </div>

          <ApprovalRiskBanner rows={risks} highlight={highlight} action={approval.actionType} />
          {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}
          <ApprovalWorks opened={ctrl.attention.opened} approval={approval} onOpen={handleOpenWorkItem} />
          <ApprovalPreviewRows rows={rest} />

          <ApprovalCardFooter
            approval={approval}
            approvalState={approvalState}
            isPending={isPending}
            targetName={targetName}
            ctrl={ctrl}
            isRemoteHost={Boolean(hostId) || relayClient.isRemoteMode()}
            isRestrictedRemote={Boolean(hostId) || relayClient.isRestrictedRemoteMode()}
            hostId={hostId}
            hostName={hostName}
          />
        </>
      )}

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

      {ctrl.errMsg && <div className="inline-apr-settled-err">{ctrl.errMsg}</div>}
    </div>
  );
}
