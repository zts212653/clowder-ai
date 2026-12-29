import { Check, ShieldCheck, ShieldOff } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Approval, ApprovalResolveBody, ApprovalResolveDecision } from "../lib/api";
import { parseWindowsElevateExecResult } from "../lib/approvalCard";
import { formatElevateRemaining, useElevateTopicSession } from "../lib/elevateSession";
import { useI18n } from "../lib/i18n";
import { ApprovalActionFooterShell } from "./ApprovalWorks";

export function ElevateApprovalFooter({
  approval,
  isPending,
  isRemoteHost,
  targetName,
  submitting,
  submittingAction,
  rejectOpen,
  setRejectOpen,
  rejectReason,
  setRejectReason,
  settledSummary,
  onRunResolve,
}: {
  approval: Approval;
  isPending: boolean;
  isRemoteHost: boolean;
  targetName: string;
  submitting: boolean;
  submittingAction: ApprovalResolveDecision | null;
  rejectOpen: boolean;
  setRejectOpen: (open: boolean) => void;
  rejectReason: string;
  setRejectReason: (reason: string) => void;
  settledSummary: ReactNode;
  onRunResolve: (body: ApprovalResolveBody) => void;
}) {
  const { L } = useI18n();
  const [pickedOption, setPickedOption] = useState<"once" | "session_5m" | null>(null);

  const execRes = parseWindowsElevateExecResult(approval.execResultJson);
  const watchSession =
    !isPending &&
    !isRemoteHost &&
    approval.status === "approved" &&
    Boolean(execRes?.sessionGranted || execRes?.sessionReused);
  const liveSession = useElevateTopicSession(approval.topicId, watchSession);

  if (!isPending) {
    const hasOutput = Boolean(execRes && (execRes.stdout?.trim() || execRes.stderr?.trim()));
    return (
      <>
        {settledSummary}
        {hasOutput && execRes && (
          <details className="inline-apr-elev-out">
            <summary>
              {L(
                `查看命令输出（退出码 ${execRes.exitCode} · ${(execRes.durationMs / 1000).toFixed(1)}s）`,
                `View command output (exit ${execRes.exitCode} · ${(execRes.durationMs / 1000).toFixed(1)}s)`,
              )}
            </summary>
            {execRes.stdout?.trim() && <pre className="inline-apr-elev-pre">{execRes.stdout}</pre>}
            {execRes.stderr?.trim() && (
              <pre className="inline-apr-elev-pre is-stderr">{execRes.stderr}</pre>
            )}
          </details>
        )}
        {liveSession.active && (
          <div className="inline-apr-elev-session">
            <span className="inline-apr-elev-session-text">
              <ShieldCheck size={13} />
              {L(
                `本话题管理员会话有效 · 剩余 ${formatElevateRemaining(liveSession.remainingSec)}`,
                `Elevated session active · ${formatElevateRemaining(liveSession.remainingSec)} left`,
              )}
            </span>
            <button
              type="button"
              className="btn danger"
              disabled={liveSession.revoking}
              onClick={() => void liveSession.revoke()}
            >
              <ShieldOff size={12} />
              <span>{liveSession.revoking ? L("收回中…", "Revoking…") : L("立即收回", "Revoke")}</span>
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <ApprovalActionFooterShell
      targetName={targetName}
      hint={
        isRemoteHost
          ? L(
              "仅限本机桌面端批准（需确认系统 UAC），远程端可查看或拒绝",
              "Local desktop required to approve OS UAC; remote clients can reject",
            )
          : L(
              "批准后将弹出系统 UAC 框 · 5 分钟会话可随时收回",
              "Triggers OS UAC prompt · 5-min session can be revoked anytime",
            )
      }
      rejectOpen={rejectOpen}
      setRejectOpen={setRejectOpen}
      rejectReason={rejectReason}
      setRejectReason={setRejectReason}
      submitting={submitting}
      onReject={() => onRunResolve({ decision: "reject", reason: rejectReason })}
    >
      {!isRemoteHost && (
        <>
          <button
            type="button"
            className="btn"
            disabled={submitting}
            title={L(
              "触发一次 UAC，并在本话题保留 5 分钟管理员会话，期间同话题后续提权免重复弹窗",
              "Prompt UAC once and keep a 5-minute elevated session for this topic",
            )}
            onClick={() => {
              setPickedOption("session_5m");
              onRunResolve({ decision: "approve", option: "session_5m" });
            }}
          >
            <ShieldCheck size={13} />
            <span>
              {submittingAction === "approve" && pickedOption === "session_5m"
                ? L("等待 UAC 并执行…", "Waiting for UAC…")
                : L("批准并免弹窗 5 分钟", "Approve (5 min)")}
            </span>
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={submitting}
            onClick={() => {
              setPickedOption("once");
              onRunResolve({ decision: "approve", option: "once" });
            }}
          >
            <Check size={13} />
            <span>
              {submittingAction === "approve" && pickedOption !== "session_5m"
                ? L("等待 UAC 并执行…", "Waiting for UAC…")
                : L("批准本次", "Approve once")}
            </span>
          </button>
        </>
      )}
    </ApprovalActionFooterShell>
  );
}
