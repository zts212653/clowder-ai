import { Check, ChevronRight, ExternalLink, Plus } from "lucide-react";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { useLayoutEffect, useMemo, useState } from "react";
import type { Agent, CompanionOpenLoop, CompanionSnapshot } from "../../lib/api";
import type { api } from "../../lib/api";
import { COMPANION_DONE_LOOPS_PAGE, sortDoneLoops, visibleDoneLoopCount } from "../../lib/companionDisplay";
import { useI18n } from "../../lib/i18n";
import {
  buildLoopDueOptions,
  formatLoopDueLabel,
  formatRelativeTime,
  type LoopPresetKey,
} from "./companionUtils";

interface CompanionLoopsTabProps {
  snapshot: CompanionSnapshot;
  mainAgent?: Agent;
  missingMembers: boolean;
  mainAgentUnavailable?: boolean;
  organizeError?: string;
  pendingLoops: CompanionOpenLoop[];
  doneLoops: CompanionOpenLoop[];
  addingLoop: boolean;
  onSetAddingLoop: (next: boolean | ((prev: boolean) => boolean)) => void;
  highlightedLoopId: string | null;
  onCreateLoop: (title: string, dueAt: string) => Promise<void>;
  onPatchLoop: (
    loop: CompanionOpenLoop,
    patch: Parameters<typeof api.updateCompanionLoop>[1],
  ) => Promise<void>;
  onDeleteLoop: (id: string) => Promise<void>;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onNewTopicFromLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}

function CompanionQuickLoopForm({
  mainAgent,
  qlTitle,
  qlPreset,
  loopDueOptions,
  onTitleChange,
  onPresetChange,
  onCancel,
  onSubmit,
}: {
  mainAgent?: Agent;
  qlTitle: string;
  qlPreset: LoopPresetKey;
  loopDueOptions: ReturnType<typeof buildLoopDueOptions>;
  onTitleChange: (next: string) => void;
  onPresetChange: (next: LoopPresetKey) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="comp-quick-loop">
      <input
        className="comp-input"
        autoFocus
        value={qlTitle}
        placeholder={L(
          `想让${mainAgent?.displayName ?? "主猫"}惦记什么？例如：周五问我体检报告`,
          `What should ${mainAgent?.displayName ?? "Main Cat"} follow up on? e.g. Ask about checkup results Friday`,
        )}
        onChange={(e) => onTitleChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
          {loopDueOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`comp-tiny-btn${qlPreset === opt.key ? " is-accent" : ""}`}
              style={qlPreset === opt.key ? { background: "var(--blue-tint)" } : undefined}
              onClick={() => onPresetChange(opt.key)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          <button type="button" className="comp-tiny-btn" onClick={onCancel}>
            {L("取消", "Cancel")}
          </button>
          <button type="button" className="comp-tiny-btn is-primary" onClick={onSubmit}>
            {L("记下", "Save")}
          </button>
        </div>
      </div>
    </div>
  );
}

function CompanionPendingLoopRow({
  lp,
  highlighted,
  onPatchLoop,
  onDeleteLoop,
  onQuoteLoop,
  onNewTopicFromLoop,
  onOpenTopic,
}: {
  lp: CompanionOpenLoop;
  highlighted: boolean;
  onPatchLoop: CompanionLoopsTabProps["onPatchLoop"];
  onDeleteLoop: (id: string) => Promise<void>;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onNewTopicFromLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const dueLabel = formatLoopDueLabel(lp, resolvedLocale);

  return (
    <div data-loop-id={lp.id} className={`comp-loop-row${highlighted ? " is-highlighted" : ""}`}>
      <button
        type="button"
        className="comp-loop-check"
        title={L("标记已闭环", "Mark done")}
        aria-label={L(`标记 ${lp.title} 已闭环`, `Mark ${lp.title} as done`)}
        onClick={() => void onPatchLoop(lp, { status: "done" })}
      >
        <Check size={10} strokeWidth={3} />
      </button>
      <div className="comp-loop-main">
        <div className="comp-loop-top">
          <span className="comp-loop-title">{lp.title}</span>
          {dueLabel && <span className="comp-loop-when">{dueLabel}</span>}
        </div>
        {lp.desc && <div className="comp-loop-desc">{lp.desc}</div>}
        {lp.sourceTopicId && onOpenTopic && (
          <button
            type="button"
            className="comp-loop-source"
            title={L(
              `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
              `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
            )}
            onClick={() => onOpenTopic(lp.sourceTopicId!)}
          >
            <ExternalLink size={11} />
            <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
          </button>
        )}
        <div className="comp-loop-foot">
          <button
            type="button"
            className="comp-tiny-btn is-accent"
            title={L("引用到输入框继续聊", "Insert into composer to chat")}
            onClick={() => onQuoteLoop(lp)}
          >
            <ChatBubbleIcon size={11} />
            <span>{L("现在聊", "Chat now")}</span>
          </button>
          <button
            type="button"
            className="comp-tiny-btn"
            title={L("在新话题草稿中展开", "Open in a new topic draft")}
            onClick={() => onNewTopicFromLoop(lp)}
          >
            <Plus size={11} />
            <span>{L("新会话", "New chat")}</span>
          </button>
          <button
            type="button"
            className="comp-tiny-btn"
            onClick={() => {
              const snoozeDate = new Date();
              snoozeDate.setDate(snoozeDate.getDate() + 2);
              snoozeDate.setHours(9, 30, 0, 0);
              void onPatchLoop(lp, { dueAt: snoozeDate.toISOString(), whenLabel: "" });
            }}
          >
            {L("推迟", "Snooze")}
          </button>
          <button
            type="button"
            className="comp-tiny-btn is-danger"
            onClick={() => void onDeleteLoop(lp.id)}
          >
            {L("删除", "Delete")}
          </button>
        </div>
      </div>
    </div>
  );
}

// The panel can clear its focus request before its scheduled scroll runs.
function scrollToDoneLoop(row: HTMLDivElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

function CompanionDoneLoopRow({
  lp,
  highlighted,
  onPatchLoop,
  onOpenTopic,
}: {
  lp: CompanionOpenLoop;
  highlighted: boolean;
  onPatchLoop: CompanionLoopsTabProps["onPatchLoop"];
  onOpenTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div
      ref={highlighted ? scrollToDoneLoop : undefined}
      data-loop-id={lp.id}
      className={`comp-loop-row is-done${highlighted ? " is-highlighted" : ""}`}
    >
      <button
        type="button"
        className="comp-loop-check"
        title={L("恢复挂念", "Reopen follow-up")}
        onClick={() => void onPatchLoop(lp, { status: "pending" })}
      >
        <Check size={10} strokeWidth={3} />
      </button>
      <div className="comp-loop-main">
        <div className="comp-loop-top">
          <span className="comp-loop-title">{lp.title}</span>
        </div>
        {lp.sourceTopicId && onOpenTopic && (
          <button
            type="button"
            className="comp-loop-source"
            title={L(
              `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
              `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
            )}
            onClick={() => onOpenTopic(lp.sourceTopicId!)}
          >
            <ExternalLink size={11} />
            <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function CompanionLoopsReflectBar({
  snapshot,
  onToggleAdd,
}: {
  snapshot: CompanionSnapshot;
  onToggleAdd: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="comp-reflect-strip">
      <span>
        {snapshot.config.lastOrganizeSummary
          ? `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)} · ${snapshot.config.lastOrganizeSummary}`
          : snapshot.config.lastOrganizedAt
            ? L(
                `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}整理`,
                `Organized ${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}`,
              )
            : L("尚未整理", "Not organized yet")}
      </span>
      <button type="button" className="comp-tiny-btn is-accent" onClick={onToggleAdd}>
        <Plus size={12} />
        <span>{L("记一条", "Add")}</span>
      </button>
    </div>
  );
}

export function CompanionLoopsTab(p: CompanionLoopsTabProps) {
  const { L, resolvedLocale } = useI18n();
  const [qlTitle, setQlTitle] = useState("");
  const [qlPreset, setQlPreset] = useState<LoopPresetKey>("tomorrow");
  const loopDueOptions = useMemo(() => buildLoopDueOptions(new Date(), resolvedLocale), [p.addingLoop, resolvedLocale]);

  const [doneLimit, setDoneLimit] = useState(0);
  const doneLoops = useMemo(() => sortDoneLoops(p.doneLoops), [p.doneLoops]);
  const focusDoneIdx = p.highlightedLoopId ? doneLoops.findIndex((lp) => lp.id === p.highlightedLoopId) : -1;
  const showDone = doneLimit > 0;
  const visibleDoneCount = Math.min(doneLimit, doneLoops.length);
  const hiddenDoneCount = doneLoops.length - visibleDoneCount;

  useLayoutEffect(() => {
    if (!doneLoops.length) setDoneLimit(0);
    else if (focusDoneIdx >= 0) {
      const count = visibleDoneLoopCount(COMPANION_DONE_LOOPS_PAGE, focusDoneIdx, doneLoops.length);
      setDoneLimit((n) => Math.max(n, count));
    }
  }, [focusDoneIdx, doneLoops.length]);

  const toggleDone = () => setDoneLimit(showDone ? 0 : COMPANION_DONE_LOOPS_PAGE);

  const handleCreate = async () => {
    const title = qlTitle.trim();
    if (!title) return;
    const freshOptions = buildLoopDueOptions(new Date(), resolvedLocale);
    const picked =
      freshOptions.find((o) => o.key === qlPreset) ??
      freshOptions.find((o) => o.key === "tomorrow") ??
      freshOptions[0];
    await p.onCreateLoop(title, picked.dueISO);
    setQlTitle("");
    p.onSetAddingLoop(false);
  };

  return (
    <>
      {!p.missingMembers && !p.mainAgentUnavailable && !p.snapshot.organizing && !p.organizeError && (
        <CompanionLoopsReflectBar snapshot={p.snapshot} onToggleAdd={() => p.onSetAddingLoop((v) => !v)} />
      )}
      {p.addingLoop && (
        <CompanionQuickLoopForm
          mainAgent={p.mainAgent}
          qlTitle={qlTitle}
          qlPreset={qlPreset}
          loopDueOptions={loopDueOptions}
          onTitleChange={setQlTitle}
          onPresetChange={setQlPreset}
          onCancel={() => p.onSetAddingLoop(false)}
          onSubmit={() => void handleCreate()}
        />
      )}
      <div className="comp-body comp-loops-body">
        {p.pendingLoops.length === 0 ? (
          <div className="comp-empty-note">
            {L(
              `暂无待跟进的挂念。平时聊到身体不适、卡壳的目标或悬着的事，${p.mainAgent?.displayName ?? "主猫"}会自动记在这里并在合适时机回访。`,
              `No pending follow-ups. When you mention something unresolved or worth checking back on, ${p.mainAgent?.displayName ?? "Main Cat"} will track it here and follow up at the right time.`,
            )}
          </div>
        ) : (
          p.pendingLoops.map((lp) => (
            <CompanionPendingLoopRow
              key={lp.id}
              lp={lp}
              highlighted={p.highlightedLoopId === lp.id}
              onPatchLoop={p.onPatchLoop}
              onDeleteLoop={p.onDeleteLoop}
              onQuoteLoop={p.onQuoteLoop}
              onNewTopicFromLoop={p.onNewTopicFromLoop}
              onOpenTopic={p.onOpenTopic}
            />
          ))
        )}
        {doneLoops.length > 0 && (
          <>
            <button type="button" className="comp-done-head" aria-expanded={showDone} onClick={toggleDone}>
              <ChevronRight size={13} aria-hidden="true" />
              <span>{L(`已闭环 (${doneLoops.length})`, `Done (${doneLoops.length})`)}</span>
            </button>
            {showDone && doneLoops.slice(0, visibleDoneCount).map((lp) => (
              <CompanionDoneLoopRow
                key={lp.id}
                lp={lp}
                highlighted={p.highlightedLoopId === lp.id}
                onPatchLoop={p.onPatchLoop}
                onOpenTopic={p.onOpenTopic}
              />
            ))}
            {showDone && hiddenDoneCount > 0 && (
              <div className="comp-done-more">
                <button
                  type="button"
                  className="comp-tiny-btn"
                  onClick={() => setDoneLimit(visibleDoneCount + COMPANION_DONE_LOOPS_PAGE)}
                >
                  {L(`加载更多（还有 ${hiddenDoneCount} 条）`, `Load more (${hiddenDoneCount} remaining)`)}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
