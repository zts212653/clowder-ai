import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import type {
  LibraryProblem,
  LibrarySkillConflictAction,
  LibraryTargetInfo,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { computeSelectPopoverPosition } from "../../lib/selectField";
import { AgentBrandIcon, dedupeBrandIconIds } from "./LibraryAgentIcons";
import { libraryProblemKey, libraryProblemTargetAgents, tildePath } from "./helpers";
import "./SkillConflictCard.css";

export interface SkillConflictEntry {
  key: string;
  skillName: string;
  problem: LibraryProblem;
  agents: string[];
  groupKey: string;
}

export interface SkillConflictRowGroup {
  skillName: string;
  entries: SkillConflictEntry[];
}

interface SkillConflictCardProps {
  entries: SkillConflictEntry[];
  rowGroups: SkillConflictRowGroup[];
  openSkills: Set<string>;
  allAgentsSkills: Set<string>;
  failedByKey: Record<string, string>;
  lastAction: LibrarySkillConflictAction | null;
  backupPath: string;
  busy: boolean;
  pendingCount: number;
  targetById: Map<string, LibraryTargetInfo>;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onTogglePaths: (skillName: string) => void;
  onExecute: (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => void;
}

interface OpenTargetState {
  entry: SkillConflictEntry;
  anchor: HTMLButtonElement;
}

function EntryBrandIcons({
  agentIds,
  targetById,
}: {
  agentIds: string[];
  targetById: Map<string, LibraryTargetInfo>;
}) {
  return (
    <>
      {dedupeBrandIconIds(agentIds, targetById).map((id) => {
        const target = targetById.get(id);
        return (
          <AgentBrandIcon
            key={id}
            id={id}
            name={target?.name ?? id}
            iconUrl={target?.iconUrl}
            size={14}
          />
        );
      })}
    </>
  );
}

function ConflictTargetPopover({
  openTarget,
  targetById,
  formatAgentsLabel,
  failErr,
  isAllAgents,
  busy,
  onClose,
  onExecute,
}: {
  openTarget: OpenTargetState;
  targetById: Map<string, LibraryTargetInfo>;
  formatAgentsLabel: (ids: string[]) => string;
  failErr?: string;
  isAllAgents: boolean;
  busy: boolean;
  onClose: (returnFocus: boolean) => void;
  onExecute: (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => void;
}) {
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const { entry, anchor } = openTarget;
  const label = formatAgentsLabel(entry.agents);
  const rawPath = entry.problem.path || entry.problem.error;
  const stopHint = isAllAgents
    ? L("停止分发将把该技能从「全部」改为固定选择", "Stopping switches this skill from \"All\" to a fixed selection")
    : undefined;

  const syncPos = useCallback(() => {
    if (!anchor.isConnected) {
      onClose(false);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const popRect = popRef.current?.getBoundingClientRect();
    const next = computeSelectPopoverPosition(
      rect,
      popRect?.width || 288,
      popRect?.height || 136,
      { width: window.innerWidth, height: window.innerHeight },
      "left",
      6,
      10,
    );
    setPos({ top: next.top, left: next.left });
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    syncPos();
  }, [syncPos, entry.key, failErr]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || anchor.contains(target)) return;
      onClose(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
      }
    };
    const onViewportChange = () => onClose(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [anchor, onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label={label}
      className="lib-conflict-chip-card"
      style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999, visibility: "hidden" }}
    >
      <div className="lib-conflict-chip-head">
        <EntryBrandIcons agentIds={entry.agents} targetById={targetById} />
        <span className="lib-conflict-ellipsis" title={label}>
          {label}
        </span>
        <button
          type="button"
          className="lib-icon-btn lib-conflict-push"
          aria-label={L("关闭", "Close")}
          onClick={() => onClose(true)}
        >
          <X size={13} />
        </button>
      </div>

      {entry.agents.length > 1 && (
        <div className="lib-conflict-hint">
          {L("共用同一本地目录，将一并处理。", "Shares one local directory and is handled together.")}
        </div>
      )}

      <code className="lib-conflict-code lib-conflict-chip-path" title={rawPath}>
        {tildePath(rawPath) || rawPath}
      </code>

      {failErr && <div className="lib-conflict-row-err is-compact">{failErr}</div>}

      <div className="lib-conflict-chip-acts">
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={busy}
          onClick={() => {
            onClose(false);
            onExecute("takeover", [entry]);
          }}
        >
          {L("备份并覆盖此端", "Overwrite this")}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          title={stopHint}
          onClick={() => {
            onClose(false);
            onExecute("stop", [entry]);
          }}
        >
          {L("仅停发此端", "Stop this")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

function ConflictEntryRow({
  group,
  open,
  openTargetKey,
  isAllAgents,
  failedByKey,
  busy,
  targetById,
  formatAgentsLabel,
  onToggleTarget,
  onTogglePaths,
  onExecute,
}: {
  group: SkillConflictRowGroup;
  open: boolean;
  openTargetKey: string | null;
  isAllAgents: boolean;
  failedByKey: Record<string, string>;
  busy: boolean;
  targetById: Map<string, LibraryTargetInfo>;
  formatAgentsLabel: (ids: string[]) => string;
  onToggleTarget: (entry: SkillConflictEntry, anchor: HTMLButtonElement) => void;
  onTogglePaths: (skillName: string) => void;
  onExecute: (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => void;
}) {
  const { L } = useI18n();
  const isSingle = group.entries.length === 1;
  const failedEntries = group.entries.filter((e) => Boolean(failedByKey[e.key]));
  const stopHint = isAllAgents
    ? L("停止分发将把该技能从「全部」改为固定选择，新增 Agent 不再自动加入", "Stopping switches this skill from \"All\" to a fixed selection")
    : undefined;

  return (
    <div className="lib-conflict-entry">
      <div className="lib-conflict-entry-head">
        <span className="lib-conflict-glyph" aria-hidden="true">
          <Sparkles size={13} />
        </span>
        <span className="lib-conflict-skill-name lib-conflict-ellipsis" title={group.skillName}>
          {group.skillName}
        </span>
        <span className="lib-tag is-warn">
          {L(`${group.entries.length} 端`, `${group.entries.length} agent(s)`)}
        </span>

        <div className="lib-conflict-row-acts">
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={busy}
            onClick={() => onExecute("takeover", group.entries)}
          >
            {isSingle ? L("备份并覆盖", "Back up & overwrite") : L("备份覆盖全部", "Overwrite all")}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            title={stopHint}
            onClick={() => onExecute("stop", group.entries)}
          >
            {L("停止分发", "Stop distributing")}
          </button>
          <button
            type="button"
            className={`lib-conflict-path-toggle${open ? " is-open" : ""}`}
            aria-expanded={open}
            onClick={() => onTogglePaths(group.skillName)}
          >
            <span>{open ? L("收起", "Hide") : L("路径", "Paths")}</span>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>
      </div>

      <div className="lib-conflict-chips">
        <div className="lib-agents is-hand">
          {group.entries.map((entry) => {
            const label = formatAgentsLabel(entry.agents);
            const failed = Boolean(failedByKey[entry.key]);
            const isOpen = openTargetKey === entry.key;
            const tip = failed
              ? L(`${label} · 写回失败 · 点击重试或处理`, `${label} · Write-back failed · Click to resolve`)
              : L(`${label} · 点击查看路径或单独处理`, `${label} · Click for path or single-agent action`);
            return (
              <button
                key={entry.key}
                type="button"
                disabled={busy}
                aria-label={label}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                title={isOpen ? undefined : tip}
                className={`lib-ag ${failed ? "is-err" : "is-conflict"}${isOpen ? " is-open" : ""}`}
                onClick={(e) => onToggleTarget(entry, e.currentTarget)}
              >
                <EntryBrandIcons agentIds={entry.agents} targetById={targetById} />
              </button>
            );
          })}
        </div>
      </div>

      {failedEntries.map((entry) => (
        <div key={`${entry.key}-err`} className="lib-conflict-row-err">
          {formatAgentsLabel(entry.agents)} · {failedByKey[entry.key]}
        </div>
      ))}

      {open && (
        <div className={`lib-conflict-paths${isSingle ? " is-single" : ""}`}>
          {group.entries.map((entry) => {
            const rawPath = entry.problem.path || entry.problem.error;
            const agentLabel = formatAgentsLabel(entry.agents);
            return (
              <div key={`${entry.key}-path`} className="lib-conflict-path-item">
                {!isSingle && (
                  <span className="lib-conflict-path-agent lib-conflict-ellipsis" title={agentLabel}>
                    {agentLabel}
                  </span>
                )}
                <code className="lib-conflict-code" title={rawPath}>
                  {tildePath(rawPath) || rawPath}
                </code>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SkillConflictBatchCard({
  entries,
  rowGroups,
  openSkills,
  allAgentsSkills,
  failedByKey,
  lastAction,
  backupPath,
  busy,
  pendingCount,
  targetById,
  bannerRef,
  onDismiss,
  onTogglePaths,
  onExecute,
}: SkillConflictCardProps) {
  const { L } = useI18n();
  const [openTarget, setOpenTarget] = useState<OpenTargetState | null>(null);
  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const activeEntry = openTarget
    ? entries.find((e) => e.key === openTarget.entry.key) ?? null
    : null;
  const activeOpenTarget =
    openTarget && activeEntry ? { entry: activeEntry, anchor: openTarget.anchor } : null;

  const closeTarget = useCallback((returnFocus: boolean) => {
    setOpenTarget((prev) => {
      if (returnFocus && prev?.anchor.isConnected) {
        window.requestAnimationFrame(() => prev.anchor.focus());
      }
      return null;
    });
  }, []);

  const toggleTarget = useCallback((entry: SkillConflictEntry, anchor: HTMLButtonElement) => {
    setOpenTarget((prev) => (prev?.entry.key === entry.key ? null : { entry, anchor }));
  }, []);

  const failedEntries = entries.filter((e) => Boolean(failedByKey[e.key]));
  const hasAllAgentsSkill = rowGroups.some((g) => allAgentsSkills.has(g.skillName));
  const retryAction: LibrarySkillConflictAction = lastAction === "stop" ? "stop" : "takeover";
  const retryLabel =
    retryAction === "stop"
      ? L(`重试停止分发（${failedEntries.length}）`, `Retry stop (${failedEntries.length})`)
      : L(`重试备份并覆盖（${failedEntries.length}）`, `Retry back up & overwrite (${failedEntries.length})`);

  return (
    <section ref={bannerRef} className="lib-card lib-conflict-card" tabIndex={-1}>
      <div className="lib-conflict-head">
        <AlertTriangle size={15} className="lib-warn-icon" />
        <b>{L("同名技能冲突", "Skill name conflicts")}</b>
        <span className="lib-conflict-meta-count">
          {L(
            `${rowGroups.length} 个技能 · ${entries.length} 端未托管`,
            `${rowGroups.length} skill(s) · ${entries.length} unmanaged`,
          )}
        </span>
        {rowGroups.length >= 2 && (
          <button
            type="button"
            className="btn btn-sm lib-conflict-push"
            disabled={busy}
            onClick={() => onExecute("takeover", entries)}
          >
            {L(`全部备份覆盖（${entries.length}）`, `Overwrite all (${entries.length})`)}
          </button>
        )}
        <button
          type="button"
          className={`lib-icon-btn${rowGroups.length < 2 ? " lib-conflict-push" : ""}`}
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={14} />
        </button>
      </div>

      <div className="lib-conflict-list">
        {rowGroups.map((group) => (
          <ConflictEntryRow
            key={group.skillName}
            group={group}
            open={openSkills.has(group.skillName)}
            openTargetKey={activeOpenTarget?.entry.key ?? null}
            isAllAgents={allAgentsSkills.has(group.skillName)}
            failedByKey={failedByKey}
            busy={busy}
            targetById={targetById}
            formatAgentsLabel={formatAgentsLabel}
            onToggleTarget={toggleTarget}
            onTogglePaths={onTogglePaths}
            onExecute={onExecute}
          />
        ))}
      </div>

      <div className="lib-conflict-foot">
        <div className="lib-conflict-hint">
          {L("覆盖前均自动备份到", "Auto-backed up to ")}
          <code className="lib-conflict-code" title={backupPath}>
            {tildePath(backupPath)}
          </code>
          {hasAllAgentsSkill
            ? L(
                "；停止分发保留本地目录并将「全部」改为固定选择。点单颗图标可查看路径或单独处理。",
                "; stopping keeps local directories and switches \"All\" to a fixed selection. Click any icon for path or single-agent actions.",
              )
            : L(
                "；停止分发保留本地目录。点单颗图标可查看路径或单独处理。",
                "; stopping keeps local directories. Click any icon for path or single-agent actions.",
              )}
        </div>

        {(failedEntries.length > 0 || (busy && pendingCount > 0)) && (
          <div className="lib-conflict-retry">
            {failedEntries.length > 0 && (
              <button
                type="button"
                className="btn ghost btn-sm"
                disabled={busy}
                onClick={() => onExecute(retryAction, failedEntries)}
              >
                {retryLabel}
              </button>
            )}
            {busy && pendingCount > 0 && (
              <span className="lib-conflict-count" aria-live="polite">
                {L(`正在处理 ${pendingCount} 端…`, `Processing ${pendingCount} agent(s)...`)}
              </span>
            )}
          </div>
        )}
      </div>

      {activeOpenTarget && (
        <ConflictTargetPopover
          openTarget={activeOpenTarget}
          targetById={targetById}
          formatAgentsLabel={formatAgentsLabel}
          failErr={failedByKey[activeOpenTarget.entry.key]}
          isAllAgents={allAgentsSkills.has(activeOpenTarget.entry.skillName)}
          busy={busy}
          onClose={closeTarget}
          onExecute={onExecute}
        />
      )}
    </section>
  );
}

export function buildConflictEntry(p: LibraryProblem): SkillConflictEntry {
  const agents = [...libraryProblemTargetAgents(p)].sort();
  return {
    key: libraryProblemKey(p),
    skillName: p.item || "",
    problem: p,
    agents,
    groupKey: agents.join(","),
  };
}
