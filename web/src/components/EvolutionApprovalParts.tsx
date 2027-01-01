import { createContext, useContext, type ReactNode } from "react";
import type { Approval, ApprovalResolveDecision } from "../lib/api";
import { useI18n } from "../lib/i18n";

type LFn = (zh: string, en: string) => string;

export interface EvolutionDetailOpenOptions {
  hostId?: string;
  hostName?: string;
}

export const EvolutionDetailOpenerContext = createContext<
  ((approval: Approval, opts?: EvolutionDetailOpenOptions) => void) | null
>(null);

export function profileFieldLabel(field: string, L: LFn) {
  const labels: Record<string, string> = {
    summary: L("分工摘要", "Role"),
    strengths: L("擅长", "Strengths"),
    cautions: L("注意", "Cautions"),
    personality: L("性格", "Personality"),
    moments: L("相处片段", "Shared moments"),
  };
  return labels[field] ?? field;
}

export function EvolutionApprovalFooter({
  approval,
  isPending,
  hostId,
  hostName,
  submitting,
  submittingAction,
  settledSummary,
  onRunResolve,
}: {
  approval: Approval;
  isPending: boolean;
  isRemoteHost?: boolean;
  hostId?: string;
  hostName?: string;
  submitting: boolean;
  submittingAction: ApprovalResolveDecision | null;
  settledSummary: ReactNode;
  onRunResolve: (body: { decision: "approve" | "reject" }) => Promise<unknown>;
}) {
  const { L } = useI18n();
  const openEvolutionDetail = useContext(EvolutionDetailOpenerContext);
  const openDetail = () =>
    openEvolutionDetail?.(approval, hostId ? { hostId, hostName } : undefined);
  if (!isPending) {
    return (
      <>
        {settledSummary}
        <div className="inline-apr-foot">
          <span className="inline-apr-gate-hint" />
          {openEvolutionDetail && (
            <div className="inline-apr-btns">
              <button type="button" className="btn" onClick={openDetail}>
                {L("查看改动详情", "View details")}
              </button>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <div className="inline-apr-foot">
      <span className="inline-apr-gate-hint">
        {L(
          "目标受保护（新建 / 锁定 / 固定 / 删除），请先查看详情再批准或拒绝",
          "Protected target (create / locked / pinned / delete) — review details before approving or rejecting",
        )}
      </span>
      <div className="inline-apr-btns">
        {openEvolutionDetail && (
          <button type="button" className="btn" onClick={openDetail}>
            {L("查看改动详情", "View details")}
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={submitting}
          onClick={() => void onRunResolve({ decision: "reject" })}
        >
          {submitting && submittingAction === "reject"
            ? L("拒绝中…", "Rejecting…")
            : L("拒绝", "Reject")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={submitting}
          onClick={() => void onRunResolve({ decision: "approve" })}
        >
          {submitting && submittingAction === "approve"
            ? L("批准中…", "Approving…")
            : L("批准", "Approve")}
        </button>
      </div>
    </div>
  );
}
