import { useEffect, useId, useRef, useState } from "react";
import { ArrowRight, Check, ChevronRight, Copy, CornerUpLeft } from "lucide-react";
import type { ActionIntent, Agent, Message } from "../lib/api";
import {
  formatHandoffCopyText,
  hasHandoffDetail,
  hasHandoffGoal,
  isHandoffNotDispatched,
  resolveVisibleThenNotify,
} from "../lib/handoffDisplay";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { formatEffortBadge, formatEffortBadgeTooltip, resolveEffortTier } from "../lib/topicEffort";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import { MarkdownContent, type MarkdownContentProps } from "./markdown/MarkdownContent";
import "./HandoffNotice.css";

interface Props extends Omit<MarkdownContentProps, "content"> {
  action: ActionIntent;
  messageStatus?: Message["status"];
  agentMap: Map<string, Agent>;
  onToggle?: () => void;
}

export function HandoffNotice({ action, messageStatus, agentMap, onToggle, ...markdown }: Props) {
  const { L } = useI18n();
  const panelId = useId();
  const head = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = window.setTimeout(() => setCopied(undefined), copied ? 1500 : 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const { targets, goal = "", effort, dispatches } = action;
  const effortLabel = effort ? formatEffortBadge(effort) : "";
  if (!targets?.length || (action.action !== "handoff" && action.action !== "parallel")) return null;
  const hasDetail = hasHandoffDetail(action);
  const notDispatched = isHandoffNotDispatched(messageStatus);
  const back = resolveVisibleThenNotify(action.thenNotify);
  const name = (id: string) => agentMap.get(id)?.displayName || id;
  const member = (id: string) => (
    <span key={id} className="handoff-member" title={name(id)}>
      <AgentAvatar agent={agentMap.get(id) ?? { displayName: id, name: id, avatar: "", color: "", adapter: "custom" }}
        size={AVATAR_SIZE.inline} showHarnessCorner={false} />
      <span className="handoff-name">{name(id)}</span>
    </span>
  );
  const actionLabel = notDispatched
    ? (action.action === "parallel"
      ? L("交接未发出 · 并行交给", "Handoff not sent · parallel to")
      : L("交接未发出 · 交给", "Handoff not sent · to"))
    : (action.action === "parallel"
      ? L("已并行交给", "Handed off in parallel to")
      : L("已交给", "Handed off to"));
  const route = (
    <>
      <span className="handoff-action">
        {hasDetail ? <ChevronRight size={13} className="handoff-chev" /> : <ArrowRight size={12} className="handoff-chev" />}
        {actionLabel}
      </span>
      {targets.slice(0, 3).map(member)}
      {targets.length > 3 && (
        <span className="handoff-more" title={targets.map(name).join(L("、", ", "))}>+{targets.length - 3}</span>
      )}
      {effortLabel && (
        <span
          className="runtime-effort-kbd is-compact"
          data-effort-tier={resolveEffortTier(effort ?? "") ?? undefined}
          title={formatEffortBadgeTooltip({ effort: effort ?? "", source: "turn", overridden: true }) || undefined}
        >
          {effortLabel}
        </span>
      )}
      {back && (
        <span className="handoff-return" title={L("完成后回流", "Return after completion")}>
          <span className="handoff-sep" aria-hidden="true">·</span>
          <CornerUpLeft size={12} />
          {L("回流", "Return to")}
          {member(back)}
        </span>
      )}
    </>
  );
  if (!hasDetail) return <div className={`handoff-static${notDispatched ? " is-not-dispatched" : ""}`}>{route}</div>;

  function toggle() {
    onToggle?.();
    if (open && head.current) {
      const timeline = head.current.closest(".timeline");
      if (timeline) {
        const offset = head.current.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 12;
        if (offset < 0) timeline.scrollTop += offset;
      }
    }
    setOpen(!open);
  }

  return (
    <div className={`handoff-wrap${open ? " is-open" : ""}${notDispatched ? " is-not-dispatched" : ""}`}>
      <div className="handoff-head" ref={head}>
        <button type="button" className="handoff-trigger" aria-expanded={open} aria-controls={panelId}
          title={open ? L("收起交接详情", "Collapse handoff details") : L("查看交接详情", "View handoff details")}
          onClick={toggle}>
          {route}
        </button>
        {open && (
          <button type="button" className={`handoff-copy${copied ? " is-copied" : ""}`} aria-live="polite"
            title={L("复制交接原文", "Copy original handoff")}
            onClick={async () => setCopied(await writeTextToClipboard(formatHandoffCopyText(action, name)))}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied === undefined ? L("复制", "Copy") : copied ? L("已复制", "Copied") : L("复制失败", "Copy failed")}</span>
          </button>
        )}
      </div>
      {open && (
        <div id={panelId} className="handoff-body thin-scroll">
          {dispatches && dispatches.length > 0 ? (
            <div className="handoff-dispatch-list">
              {dispatches.map((d) => {
                const dEffort = d.effort ? formatEffortBadge(d.effort) : "";
                return (
                  <div key={d.target} className="handoff-dispatch-item">
                    <div className="handoff-dispatch-head">
                      {member(d.target)}
                      {dEffort && (
                        <span
                          className="runtime-effort-kbd is-compact"
                          data-effort-tier={resolveEffortTier(d.effort ?? "") ?? undefined}
                          title={formatEffortBadgeTooltip({ effort: d.effort ?? "", source: "turn", overridden: true }) || undefined}
                        >
                          {dEffort}
                        </span>
                      )}
                    </div>
                    {hasHandoffGoal(d.goal) ? (
                      <MarkdownContent {...markdown} content={d.goal ?? ""} compact />
                    ) : (
                      <div className="handoff-dispatch-empty">{L("（无附加说明）", "(No extra instructions)")}</div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <>
              {targets.length > 3 && (
                <div className="handoff-all">
                  <span className="handoff-all-label">{L("全部接收成员：", "All recipients:")}</span>
                  {targets.map(member)}
                </div>
              )}
              <MarkdownContent {...markdown} content={goal} compact />
            </>
          )}
        </div>
      )}
    </div>
  );
}
