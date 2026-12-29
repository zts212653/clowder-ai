import { Suspense, createContext, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Agent, Approval, WorkCardRef } from "../lib/api";
import { approvalWorks } from "../lib/approvalCard";
import { relayClient } from "../lib/relayClient";
import { useI18n } from "../lib/i18n";
import { getWorkKindLabel } from "../lib/workFormat";
import { workQuote } from "../lib/works";
import { LightboxShell } from "./markdown/MediaLightbox";
import { workFormat } from "../ui/MessageWorkCard";
import "./ApprovalWorks.css";

const WorkPreviewSurface = lazy(() =>
  import("./WorkPreviewSurface").then((m) => ({ default: m.WorkPreviewSurface })),
);

export const InboxFeedback = createContext<{
  approvalId: string;
  item: WorkCardRef;
  consume: () => void;
} | null>(null);

export function ApprovalWorks({ approval, onOpen, opened = [], variant = "card" }: {
  opened?: string[];
  approval?: Approval;
  onOpen: (ref: WorkCardRef) => void;
  variant?: "card" | "chip" | "inline";
}) {
  const { resolvedLocale, L } = useI18n();
  const refs = approval && approvalWorks(approval);
  if (!refs?.length) return null;
  if (variant === "chip" || variant === "inline") {
    const wrapClass = variant === "chip" ? "approval-works is-chip" : "approval-works is-inline";
    const btnClass = variant === "chip" ? "approval-work-chip" : "approval-work-inline";
    return (
      <div className={wrapClass}>
        {refs.map((ref) => {
          const [, Icon, tone] = workFormat(ref, resolvedLocale);
          const seen = opened.includes(ref.workId);
          return (
            <button
              type="button"
              key={ref.workId}
              className={btnClass}
              title={`${ref.title} · v${ref.version}`}
              onClick={() => onOpen(ref)}
            >
              <span className="approval-work-mini-ico" style={{ color: `var(--${tone})` }}>
                <Icon size={variant === "chip" ? 14 : 13} />
              </span>
              <span className="approval-work-mini-title">{ref.title}</span>
              {seen && <span className="approval-work-mini-seen">{L("已看", "Opened")}</span>}
              <span className="approval-work-mini-ver">v{ref.version}</span>
              <ArrowUpRight size={variant === "chip" ? 13 : 12} className="approval-work-mini-arrow" />
            </button>
          );
        })}
      </div>
    );
  }
  return <div className="approval-works">
    {refs.map(ref => {
      const [format, Icon, tone] = workFormat(ref, resolvedLocale);
      return <button type="button" key={ref.workId} title={ref.title} onClick={() => onOpen(ref)}>
        <span className="msg-work-icon" style={{ color: "var(--" + tone + ")" }}><Icon size={18} /></span>
        <span className="approval-work-info">
          <span>{ref.title}</span>
          <span>{ref.kind === "image" ? format : getWorkKindLabel(ref.kind, resolvedLocale)}{ref.agentName && " · " + ref.agentName}</span>
        </span>
        {opened.includes(ref.workId) && <small style={{ color: "var(--green)" }}>{L("已看", "Opened")}</small>}
        <small>v{ref.version}</small><ArrowUpRight size={14} />
      </button>;
    })}
  </div>;
}

export function ApprovalPreview({ item, agents, hostId, hostName, onClose, onFeedback, onFillComposer }: {
  item: WorkCardRef;
  agents: Agent[];
  hostId?: string;
  hostName?: string;
  onClose: () => void;
  onFeedback?: () => void;
  onFillComposer?: (text: string) => void;
}) {
  const { L } = useI18n();
  const remote = hostId && hostId !== relayClient.getActiveHostId();
  return <LightboxShell title={item.title + " · v" + item.version} onClose={onClose}>
    {remote && <div className="approval-source">{hostName || hostId} · {L("只读", "Read only")}</div>}
    <Suspense fallback={null}>
      <WorkPreviewSurface key={[hostId, item.workId, item.version].join(":")} embedded agents={agents} hostId={hostId} workId={item.workId}
        initialVersion={item.version} fallbackRef={item} allowWindowFullscreen={false}
        onReturn={onClose} onFeedback={onFeedback}
        onQuoteWork={remote || !onFillComposer ? undefined : (work, version) => {
          onFillComposer(workQuote(work, version.version) + " ");
          onClose();
        }} />
    </Suspense>
  </LightboxShell>;
}

export function ApprovalHistoryWorks({ approval, agents, hostId }: {
  approval: Approval;
  agents: Agent[];
  hostId?: string;
}) {
  const [item, setItem] = useState<WorkCardRef | null>(null);
  return <>
    <ApprovalWorks approval={approval} onOpen={setItem} />
    {item && <ApprovalPreview item={item} agents={agents} hostId={hostId} onClose={() => setItem(null)} />}
  </>;
}

export function ApprovalActionFooterShell({
  targetName,
  hint,
  rejectOpen,
  setRejectOpen,
  rejectReason,
  setRejectReason,
  submitting,
  onReject,
  children,
}: {
  targetName: string;
  hint: string;
  rejectOpen: boolean;
  setRejectOpen: (open: boolean) => void;
  rejectReason: string;
  setRejectReason: (reason: string) => void;
  submitting: boolean;
  onReject: () => void;
  children?: ReactNode;
}) {
  const { L } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (rejectOpen) {
      inputRef.current?.focus();
    }
  }, [rejectOpen]);

  return (
    <>
      {rejectOpen && (
        <div className="inline-apr-input-row">
          <input
            ref={inputRef}
            type="text"
            className="inline-apr-input"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                onReject();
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
          <button type="button" className="btn danger" disabled={submitting} onClick={onReject}>
            {L("确认拒绝", "Reject")}
          </button>
          <button type="button" className="btn" disabled={submitting} onClick={() => setRejectOpen(false)}>
            {L("取消", "Cancel")}
          </button>
        </div>
      )}
      <div className="inline-apr-foot">
        <span className="inline-apr-gate-hint">{hint}</span>
        <div className="inline-apr-btns">
          {!rejectOpen && (
            <button type="button" className="btn" disabled={submitting} onClick={() => setRejectOpen(true)}>
              {L("拒绝", "Reject")}
            </button>
          )}
          {children}
        </div>
      </div>
    </>
  );
}

export function ApprovalPreviewRows({ rows }: { rows: NonNullable<Approval["preview"]> }) {
  if (rows.length === 0) return null;
  return (
    <div className="inline-apr-kv">
      {rows.map((row, idx) => (
        <div className="inline-apr-kv-row" key={`${row.label}-${idx}`}>
          <span className="inline-apr-kv-k">{row.label}</span>
          <span className="inline-apr-kv-v">
            {row.mono ? <span className="inline-apr-mono">{row.value}</span> : row.value}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ApprovalRiskBanner({ rows, highlight, action }: {
  rows: NonNullable<Approval["preview"]>; highlight: boolean; action: string;
}) {
  const { L } = useI18n();
  if (!rows.length && highlight) {
    const send = action === "friend.send" || action === "group.send";
    rows = [{ label: L("风险提示", "Risk"), value: send
      ? L("将向外发送内容，请核对收件人和正文。", "Check recipients and content before sending.")
      : L("将删除目标，请核对删除范围。", "Check what will be deleted.") }];
  }
  return <ApprovalPreviewRows rows={rows} />;
}
