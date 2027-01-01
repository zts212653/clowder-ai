import { ChevronDown } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import type { CompanionMemory, CompanionOrganizeRun } from "../../lib/api";
import { describeOrganizeRun } from "../../lib/companionOrganize";
import { useI18n } from "../../lib/i18n";
import { formatMessageFullTime, formatMessageTime } from "../../lib/messageTime";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { useTimelineActions, useTimelineEnv } from "../ChatTimelineContext";
import "./CompanionOrganizeRow.css";

const LIST_PAGE = 20;

export interface CompanionOrganizeView {
  runs: CompanionOrganizeRun[];
  live: boolean;
  memories: readonly CompanionMemory[];
  onOpenMemory?: (memoryId: string) => void;
}

function RunTime({ at }: { at: string }) {
  const { resolvedLocale } = useI18n();
  return (
    <time className="org-time tnum" dateTime={at} title={formatMessageFullTime(at, resolvedLocale)}>
      {formatMessageTime(at, new Date(), resolvedLocale)}
    </time>
  );
}

/**
 * One line in the companion chat for every organize pass that ran between two messages:
 * the latest one in words, the rest folded behind a count. `live` turns the line into the
 * running state in place, so finishing a pass never moves the chat.
 */
export function CompanionOrganizeRow({
  runs,
  live,
  memories,
  onOpenMemory,
}: Omit<CompanionOrganizeView, "runs"> & {
  /** Oldest first. */
  runs: readonly CompanionOrganizeRun[];
}) {
  const { L, resolvedLocale } = useI18n();
  const { agentMap } = useTimelineEnv();
  const { onToggleBody } = useTimelineActions();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(LIST_PAGE);
  const memoryTitles = useMemo(() => new Map(memories.map((m) => [m.id, m.title])), [memories]);
  const agentNames = useMemo(
    () => new Map([...agentMap].map(([id, a]) => [id, a.displayName || a.name])),
    [agentMap],
  );

  const newestFirst = [...runs].reverse();
  const latest = live ? undefined : newestFirst[0];
  const rest = live ? newestFirst : newestFirst.slice(1);

  const moreLabel = (n: number) => L(`还有 ${n} 次`, `${n} more`);
  const renderRun = (run: CompanionOrganizeRun, verb: string) => {
    const { names, extras } = describeOrganizeRun(run, memoryTitles, agentNames, resolvedLocale);
    if (names.length + extras.length === 0) return L("没有需要更新的", "Nothing to update");
    return (
      <>
        {names.length > 0 && verb}
        {names.map((n, i) => (
          <Fragment key={n.key}>
            {i > 0 && L("、", ", ")}
            {n.memoryId && onOpenMemory ? (
              <button type="button" className="org-name" onClick={() => onOpenMemory(n.memoryId!)}>
                {n.label}
              </button>
            ) : (
              <span className="org-name">{n.label}</span>
            )}
          </Fragment>
        ))}
        {names.length > 0 && extras.length > 0 && L("，", ", ")}
        {extras.join(L("，", ", "))}
      </>
    );
  };

  return (
    <div className={`org-row${open ? " is-open" : ""}`}>
      <div className="sys-anchor">
        <div className="sys-anchor-inner" role={live ? "status" : undefined} key={live ? "live" : "done"}>
          {latest ? (
            <span className="sys-anchor-text">
              <RunTime at={latest.at} /> {renderRun(latest, L("更新了 ", "Updated "))}
              {rest.length > 0 && (
                <button
                  type="button"
                  className="org-more"
                  aria-expanded={open}
                  onClick={() => {
                    onToggleBody();
                    setOpen((v) => !v);
                  }}
                >
                  {moreLabel(rest.length)}
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              )}
            </span>
          ) : (
            <>
              <WorkingIndicator size={12} />
              <span className="org-live">{L("正在整理记忆", "Organizing memories")}</span>
            </>
          )}
        </div>
      </div>
      {open && rest.length > 0 && (
        <div className="org-list">
          {rest.slice(0, limit).map((run, i) => (
            <Fragment key={`${run.at}-${rest.length - i}`}>
              <RunTime at={run.at} />
              <span className="org-what">{renderRun(run, "")}</span>
            </Fragment>
          ))}
          {rest.length > limit && (
            <button
              type="button"
              className="org-more org-older"
              onClick={() => {
                onToggleBody();
                setLimit((n) => n + LIST_PAGE);
              }}
            >
              {moreLabel(rest.length - limit)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
