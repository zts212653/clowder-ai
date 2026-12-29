import { AlertTriangle, Check, CheckSquare, ChevronDown, ChevronUp, Pencil } from "lucide-react";
import { useState, type RefObject } from "react";
import type { Agent, Approval, ApprovalResolveBody, ApprovalResolveDecision, WorkCardRef } from "../lib/api";
import {
  DECISION_NOTE_MAX_RUNES,
  DECISION_NOTE_WARN_REMAINING,
  approvalWorks,
  buildDecisionSkipSubmission,
  classifyApprovalState,
  hasDecisionArchiveDetails,
  resolveDecisionForm,
  stripLegacyRecSuffix,
} from "../lib/approvalCard";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { ApprovalPreviewRows, ApprovalWorks } from "./ApprovalWorks";
import "./DecisionCardBody.css";

type ApprovalState = ReturnType<typeof classifyApprovalState>;
type SubmittingAction = ApprovalResolveDecision | null;

export interface DecisionCardBodyProps {
  approval: Approval;
  agent: Agent | undefined;
  approvalState: ApprovalState;
  isPending: boolean;
  label: string;
  risks: NonNullable<Approval["preview"]>;
  rest: NonNullable<Approval["preview"]>;
  decisionForm: ReturnType<typeof resolveDecisionForm>;
  pickedOptId: string;
  setPickedOptId: (id: string) => void;
  customNote: string;
  setCustomNote: (note: string) => void;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  openedWorks: string[];
  submitting: boolean;
  submittingAction: SubmittingAction;
  onOpenWorkItem: (item: WorkCardRef) => void;
  onSubmitDecision: () => void;
  onRunResolve: (body: ApprovalResolveBody) => Promise<{ ok: boolean; approval?: Approval }>;
}

function DecisionRiskList({
  rows,
  heading,
}: {
  rows: NonNullable<Approval["preview"]>;
  heading: string;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="inline-apr-decision-risks">
      <span className="inline-apr-decision-risks-head">
        <AlertTriangle size={12} /> {heading}
      </span>
      {rows.map((row, idx) => (
        <div className="inline-apr-decision-risk-row" key={`${row.label}-${idx}`}>
          <span className="inline-apr-decision-risk-k">{row.label} ·</span>
          <span className="inline-apr-decision-risk-v">{row.value}</span>
        </div>
      ))}
    </div>
  );
}

function DecisionStatusText({
  isPending,
  approvalState,
  label,
}: {
  isPending: boolean;
  approvalState: ApprovalState;
  label: string;
}) {
  const { L } = useI18n();
  if (isPending) {
    return (
      <span className="inline-apr-status is-pending">
        <CheckSquare size={12} /> {label}
      </span>
    );
  }
  if (approvalState === "approved") {
    return (
      <span className="inline-apr-status is-ok">
        <Check size={12} /> {L("已拍板", "Decided")}
      </span>
    );
  }
  if (approvalState === "custom_reply") {
    return (
      <span className="inline-apr-status is-ok">
        <Check size={12} /> {L("已回复", "Responded")}
      </span>
    );
  }
  if (approvalState === "skipped") {
    return <span className="inline-apr-status is-muted">{L("已跳过", "Skipped")}</span>;
  }
  return <span className="inline-apr-status is-muted">{L("已撤回", "Canceled")}</span>;
}

function DecisionSettledCard({
  approval,
  agent,
  approvalState,
  label,
  risks,
  rest,
  openedWorks,
  onOpenWorkItem,
}: Pick<
  DecisionCardBodyProps,
  "approval" | "agent" | "approvalState" | "label" | "risks" | "rest" | "openedWorks" | "onOpenWorkItem"
>) {
  const { L } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const options = approval.options ?? [];
  const works = approvalWorks(approval);
  const showDetailsToggle = hasDecisionArchiveDetails(approval);
  const chosenLabel = approval.chosenOption ? stripLegacyRecSuffix(approval.chosenOption) : "";
  const note = approval.decisionReason ?? "";
  const multilineNote = note.includes("\n");

  return (
    <>
      <div className="inline-apr-head is-decision-head">
        <div className="inline-apr-head-left">
          {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />}
          <span className="inline-apr-title">{approval.title}</span>
        </div>
        <div className="inline-apr-head-right">
          <DecisionStatusText isPending={false} approvalState={approvalState} label={label} />
          {showDetailsToggle && (
            <button
              type="button"
              className="inline-apr-expand-btn"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <span>{detailsOpen ? L("收起", "Hide") : L("详情", "Details")}</span>
              {detailsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
        </div>
      </div>

      <div className={`inline-apr-decision-settled${agent ? " has-avatar" : ""}`}>
        <div className="inline-apr-decision-outcome">
          {approvalState === "approved" ? (
            <>
              <span className="inline-apr-decision-val">
                {chosenLabel || L("已拍板", "Decided")}
              </span>
              {note && (
                <span className={`inline-apr-decision-note${multilineNote ? " is-block" : ""}`}>
                  {multilineNote ? note : `· ${note}`}
                </span>
              )}
            </>
          ) : approvalState === "custom_reply" ? (
            multilineNote ? (
              <span className="inline-apr-decision-note is-block is-primary">{note}</span>
            ) : (
              <span className="inline-apr-decision-val">
                {L(`「${note}」`, `“${note}”`)}
              </span>
            )
          ) : approvalState === "skipped" ? (
            <span className="inline-apr-decision-note">{L("已跳过本次拍板", "Skipped")}</span>
          ) : (
            <span className="inline-apr-decision-note">
              {note || L("已撤回", "Canceled")}
            </span>
          )}
        </div>
        {works.length > 0 && (
          <ApprovalWorks
            variant="inline"
            opened={openedWorks}
            approval={approval}
            onOpen={onOpenWorkItem}
          />
        )}
      </div>

      {detailsOpen && (
        <div className="inline-apr-decision-archive">
          {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}
          {options.length > 0 && (
            <div className="inline-apr-archive-opts">
              {options.map((opt) => {
                const isChosen = approval.chosenOption === opt.label;
                return (
                  <div
                    key={opt.id}
                    className={`inline-apr-archive-opt${isChosen ? " is-picked" : ""}`}
                  >
                    <span className="inline-apr-archive-dot" aria-hidden="true">
                      {isChosen ? "✓" : "○"}
                    </span>
                    <span>
                      {stripLegacyRecSuffix(opt.label)}
                      {opt.description && (
                        <span className="inline-apr-archive-desc"> — {opt.description}</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <DecisionRiskList rows={risks} heading={L("原权衡说明", "Original tradeoffs & risks")} />
          <ApprovalPreviewRows rows={rest} />
        </div>
      )}
    </>
  );
}

function DecisionPendingCard(props: DecisionCardBodyProps) {
  const {
    approval,
    agent,
    approvalState,
    label,
    risks,
    rest,
    decisionForm,
    pickedOptId,
    setPickedOptId,
    customNote,
    setCustomNote,
    noteRef,
    openedWorks,
    submitting,
    submittingAction,
    onOpenWorkItem,
    onSubmitDecision,
    onRunResolve,
  } = props;
  const { L } = useI18n();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const options = approval.options ?? [];
  const works = approvalWorks(approval);
  const picked = decisionForm.picked;
  const excess = decisionForm.excess;
  const nearLimit = excess >= -DECISION_NOTE_WARN_REMAINING && decisionForm.count > 0;
  const pickedLabel = picked ? stripLegacyRecSuffix(picked.label) : "";
  const showMetaHint =
    excess > 0 ||
    nearLimit ||
    Boolean(picked && approval.allowNote && decisionForm.count > 0);

  return (
    <>
      <div className="inline-apr-head is-decision-head">
        <div className="inline-apr-head-left">
          {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />}
          <span className="inline-apr-title">{approval.title}</span>
        </div>
        <div className="inline-apr-head-right">
          <DecisionStatusText isPending approvalState={approvalState} label={label} />
        </div>
      </div>

      {(approval.summary || works.length > 0) && (
        <div className={`inline-apr-decision-ctx${agent ? " has-avatar" : ""}`}>
          {approval.summary && (
            <div
              className={`inline-apr-decision-summary${summaryOpen ? " is-expanded" : ""}`}
              onClick={() => {
                if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
                setSummaryOpen((open) => !open);
              }}
            >
              {approval.summary}
            </div>
          )}
          {works.length > 0 && (
            <ApprovalWorks
              variant="chip"
              opened={openedWorks}
              approval={approval}
              onOpen={onOpenWorkItem}
            />
          )}
        </div>
      )}

      <ApprovalPreviewRows rows={rest} />

      {options.length > 0 && (
        <div className="inline-apr-decision-opts">
          {options.map((opt) => {
            const isPicked = pickedOptId === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`inline-apr-decision-opt${isPicked ? " is-picked" : ""}`}
                disabled={submitting}
                aria-pressed={isPicked}
                onClick={() => setPickedOptId(approval.allowNote && isPicked ? "" : opt.id)}
              >
                <span className="inline-apr-radio" aria-hidden="true" />
                <span className="inline-apr-decision-opt-body">
                  <div className="inline-apr-opt-label">
                    {stripLegacyRecSuffix(opt.label)}
                    {opt.recommended && (
                      <small className="inline-apr-rec">{L("推荐", "Recommended")}</small>
                    )}
                  </div>
                  {opt.description && <div className="inline-apr-opt-desc">{opt.description}</div>}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <DecisionRiskList rows={risks} heading={L("权衡与风险", "Tradeoffs & risks")} />

      <div className="inline-apr-decision-foot">
        {showMetaHint && (
          <div className="inline-apr-decision-meta" aria-live="polite">
            <span className={`inline-apr-gate-hint${excess > 0 ? " is-over" : ""}`}>
              {excess > 0
                ? L(
                    `已超出 ${excess} 字（上限 ${DECISION_NOTE_MAX_RUNES} 字）`,
                    `${excess} over the ${DECISION_NOTE_MAX_RUNES} character limit`,
                  )
                : picked && decisionForm.count > 0
                  ? L(`附意见至「${pickedLabel}」`, `Comment on “${pickedLabel}”`)
                  : ""}
              {nearLimit && excess <= 0 && `${picked ? " · " : ""}${decisionForm.count}/${DECISION_NOTE_MAX_RUNES}`}
            </span>
            {picked && approval.allowNote && (
              <button
                type="button"
                className="inline-apr-link-btn"
                disabled={submitting}
                onClick={() => setPickedOptId("")}
              >
                {L("取消选择", "Clear selection")}
              </button>
            )}
          </div>
        )}
        <div className="inline-apr-decision-foot-row">
          {approval.allowNote ? (
            <label className={`inline-apr-decision-note-wrap${excess > 0 ? " is-over" : ""}`}>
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
                    ? L(`给「${pickedLabel}」补一句（可选）`, `Optional note for “${pickedLabel}”`)
                    : L("补充意见，或直接输入回复…", "Add a note, or reply directly…")
                }
                disabled={submitting}
              />
            </label>
          ) : (
            <span className="inline-apr-decision-spacer" />
          )}
          <div className="inline-apr-decision-foot-btns">
            <button
              type="button"
              className="inline-apr-ghost-btn"
              disabled={submitting}
              title={
                customNote.trim()
                  ? L("跳过本次拍板，不发送已输入内容", "Skip this decision without sending your draft")
                  : L("跳过本次拍板，关闭待办", "Skip this decision and dismiss pending item")
              }
              onClick={() => void onRunResolve(buildDecisionSkipSubmission())}
            >
              {submittingAction === "skip" ? L("跳过中…", "Skipping…") : L("跳过", "Skip")}
            </button>
            <button
              type="button"
              className="btn primary is-compact"
              disabled={submitting || !decisionForm.canSubmit}
              onClick={onSubmitDecision}
            >
              <Check size={13} />
              <span>
                {submittingAction === "choose" || submittingAction === "steer"
                  ? L("提交中…", "Submitting…")
                  : picked
                    ? decisionForm.count
                      ? L("拍板并附言", "Decide & comment")
                      : L("确认拍板", "Confirm")
                    : decisionForm.count
                      ? L("直接回复", "Send reply")
                      : L("拍板", "Decide")}
              </span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export function DecisionCardBody(props: DecisionCardBodyProps) {
  if (!props.isPending) {
    return <DecisionSettledCard {...props} />;
  }
  return <DecisionPendingCard {...props} />;
}
