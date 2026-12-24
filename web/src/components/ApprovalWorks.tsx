import { createContext, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { Agent, Approval, WorkCardRef } from "../lib/api";
import { approvalWorks } from "../lib/approvalCard";
import { relayClient } from "../lib/relayClient";
import { useI18n } from "../lib/i18n";
import { workQuote } from "../lib/works";
import { LightboxShell } from "./markdown/MediaLightbox";
import { workFormat } from "../ui/MessageWorkCard";
import { getWorkKindLabel, WorkPreviewSurface } from "./WorkPreviewSurface";
import "./ApprovalWorks.css";

export const InboxFeedback = createContext<{
  approvalId: string;
  item: WorkCardRef;
  consume: () => void;
} | null>(null);

export function ApprovalWorks({ approval, onOpen }: {
  approval?: Approval;
  onOpen: (ref: WorkCardRef) => void;
}) {
  const { resolvedLocale } = useI18n();
  const refs = approval && approvalWorks(approval);
  if (!refs?.length) return null;
  return <div className="approval-works">
    {refs.map(ref => {
      const [format, Icon, tone] = workFormat(ref, resolvedLocale);
      return <button type="button" key={ref.workId} title={ref.title} onClick={() => onOpen(ref)}>
        <span className="msg-work-icon" style={{ color: "var(--" + tone + ")" }}><Icon size={18} /></span>
        <span className="approval-work-info">
          <span>{ref.title}</span>
          <span>{ref.kind === "image" ? format : getWorkKindLabel(ref.kind, resolvedLocale)}{ref.agentName && " · " + ref.agentName}</span>
        </span>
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
    <WorkPreviewSurface key={[hostId, item.workId, item.version].join(":")} embedded agents={agents} hostId={hostId} workId={item.workId}
      initialVersion={item.version} fallbackRef={item} allowWindowFullscreen={false}
      onReturn={onClose} onFeedback={onFeedback}
      onQuoteWork={remote || !onFillComposer ? undefined : (work, version) => {
        onFillComposer(workQuote(work, version.version) + " ");
        onClose();
      }} />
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
