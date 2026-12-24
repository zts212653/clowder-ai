import { useEffect, useRef } from "react";
import { AlertTriangle, X } from "lucide-react";
import type {
  LibraryProblem,
  LibrarySkillConflictAction,
  LibraryTargetInfo,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon } from "./LibraryAgentIcons";
import { SelectField } from "../../ui/SelectField";
import { libraryProblemKey, libraryProblemTargetAgents } from "./helpers";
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
  totalSkills: number;
  totalDirs: number;
  visibleEntries: SkillConflictEntry[];
  rowGroups: SkillConflictRowGroup[];
  filterAgent: string;
  filterOptions: { value: string; label: string }[];
  filterNotice: string;
  selectedKeys: Set<string>;
  openSkills: Set<string>;
  failedByKey: Record<string, string>;
  lastAction: LibrarySkillConflictAction | null;
  allAgentsSelectedCount: number;
  hasSharedDir: boolean;
  backupPath: string;
  busy: boolean;
  pendingCount: number;
  targetById: Map<string, LibraryTargetInfo>;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onFilterChange: (nextAgent: string) => void;
  onToggleAllVisible: (checked: boolean) => void;
  onToggleSkill: (skillName: string, entries: SkillConflictEntry[], checked: boolean) => void;
  onToggleEntry: (key: string) => void;
  onTogglePaths: (skillName: string) => void;
  onExecute: (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => void;
}

function IndeterminateCheckbox({
  checked,
  mixed,
  disabled,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  mixed: boolean;
  disabled: boolean;
  ariaLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = mixed && !checked;
    }
  }, [mixed, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

function ConflictEntryRow({
  group,
  selectedKeys,
  open,
  failedByKey,
  busy,
  targetById,
  formatAgentsLabel,
  onToggleSkill,
  onToggleEntry,
  onTogglePaths,
}: {
  group: SkillConflictRowGroup;
  selectedKeys: Set<string>;
  open: boolean;
  failedByKey: Record<string, string>;
  busy: boolean;
  targetById: Map<string, LibraryTargetInfo>;
  formatAgentsLabel: (ids: string[]) => string;
  onToggleSkill: (skillName: string, entries: SkillConflictEntry[], checked: boolean) => void;
  onToggleEntry: (key: string) => void;
  onTogglePaths: (skillName: string) => void;
}) {
  const { L } = useI18n();
  const checkedCount = group.entries.filter((e) => selectedKeys.has(e.key)).length;
  const allChecked = group.entries.length > 0 && checkedCount === group.entries.length;
  const mixed = checkedCount > 0 && checkedCount < group.entries.length;
  const isSingle = group.entries.length === 1;

  return (
    <div className={`lib-conflict-entry${checkedCount > 0 ? " is-selected" : ""}`}>
      <div className="lib-conflict-line">
        <label className="lib-conflict-check lib-conflict-skill">
          <IndeterminateCheckbox
            checked={allChecked}
            mixed={mixed}
            disabled={busy}
            ariaLabel={group.skillName}
            onChange={(next) => onToggleSkill(group.skillName, group.entries, next)}
          />
          <span className="lib-conflict-skill-name">{group.skillName}</span>
        </label>

        <div className="lib-conflict-targets">
          {group.entries.map((entry) => {
            const label = formatAgentsLabel(entry.agents);
            const icons = entry.agents.map((id) => {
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
            });
            if (isSingle) {
              return (
                <span key={entry.key} className="lib-conflict-brand">
                  {icons}
                  <span>{label}</span>
                </span>
              );
            }
            return (
              <label key={entry.key} className="lib-conflict-check lib-conflict-target">
                <input
                  type="checkbox"
                  checked={selectedKeys.has(entry.key)}
                  disabled={busy}
                  onChange={() => onToggleEntry(entry.key)}
                />
                {icons}
                <span>{label}</span>
              </label>
            );
          })}
        </div>

        <button
          type="button"
          className="lib-conflict-link lib-conflict-path-toggle"
          aria-expanded={open}
          onClick={() => onTogglePaths(group.skillName)}
        >
          {open ? L("收起", "Hide") : L("路径", "Path")}
        </button>
      </div>

      {group.entries.map((entry) => {
        const failErr = failedByKey[entry.key];
        if (!failErr && !open) return null;
        return (
          <div key={`${entry.key}-meta`} className="lib-conflict-meta">
            {failErr && (
              <div className="lib-conflict-row-err">
                {formatAgentsLabel(entry.agents)} · {failErr}
              </div>
            )}
            {open && (
              <div className="lib-conflict-row-path">
                {!isSingle && (
                  <span className="lib-conflict-path-agent">
                    {formatAgentsLabel(entry.agents)}
                  </span>
                )}
                <code>{entry.problem.path || entry.problem.error}</code>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SkillConflictBatchCard({
  totalSkills,
  totalDirs,
  visibleEntries,
  rowGroups,
  filterAgent,
  filterOptions,
  filterNotice,
  selectedKeys,
  openSkills,
  failedByKey,
  lastAction,
  allAgentsSelectedCount,
  hasSharedDir,
  backupPath,
  busy,
  pendingCount,
  targetById,
  bannerRef,
  onDismiss,
  onFilterChange,
  onToggleAllVisible,
  onToggleSkill,
  onToggleEntry,
  onTogglePaths,
  onExecute,
}: SkillConflictCardProps) {
  const { L } = useI18n();
  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const selectedEntries = visibleEntries.filter((e) => selectedKeys.has(e.key));
  const selectedSkillCount = new Set(selectedEntries.map((e) => e.skillName)).size;
  const allVisibleChecked =
    visibleEntries.length > 0 && selectedEntries.length === visibleEntries.length;
  const visibleMixed =
    selectedEntries.length > 0 && selectedEntries.length < visibleEntries.length;
  const failedEntries = visibleEntries.filter((e) => Boolean(failedByKey[e.key]));
  const showToolbar = totalSkills >= 2 || totalDirs >= 3;

  const retryAction: LibrarySkillConflictAction = lastAction === "stop" ? "stop" : "takeover";
  const retryLabel =
    retryAction === "stop"
      ? L(`重试停止分发（${failedEntries.length}）`, `Retry stop (${failedEntries.length})`)
      : L(
          `重试备份并覆盖（${failedEntries.length}）`,
          `Retry back up & overwrite (${failedEntries.length})`,
        );

  return (
    <section
      ref={bannerRef}
      className="lib-banner is-warn is-stack lib-conflict-card"
      tabIndex={-1}
    >
      <div className="lib-banner-line lib-banner-head">
        <AlertTriangle size={14} className="lib-warn-icon" />
        <b>
          {L(
            `同名技能冲突　${totalSkills} 个技能 · ${totalDirs} 个目录`,
            `Skill name conflicts · ${totalSkills} skill(s) · ${totalDirs} dir(s)`,
          )}
        </b>
        <button
          type="button"
          className="lib-icon-btn"
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={13} />
        </button>
      </div>

      {showToolbar && (
        <div className="lib-conflict-toolbar">
          <label className="lib-conflict-check">
            <IndeterminateCheckbox
              checked={allVisibleChecked}
              mixed={visibleMixed}
              disabled={busy}
              onChange={onToggleAllVisible}
            />
            <span>
              {L(
                `全选当前 ${visibleEntries.length} 个目录`,
                `Select all ${visibleEntries.length} dir(s)`,
              )}
            </span>
          </label>
          <span className="lib-conflict-hint lib-conflict-push" role="status">
            {filterNotice ||
              (selectedEntries.length > 0
                ? L("切换筛选会清空勾选", "Changing filter clears selection")
                : "")}
          </span>
          <SelectField
            variant="filter"
            defaultValue="all"
            ariaLabel={L("筛选 CLI", "Filter CLI")}
            value={filterAgent}
            options={filterOptions}
            onChange={onFilterChange}
          />
        </div>
      )}

      <div className="lib-conflict-list">
        {rowGroups.map((group) => (
          <ConflictEntryRow
            key={group.skillName}
            group={group}
            selectedKeys={selectedKeys}
            open={openSkills.has(group.skillName)}
            failedByKey={failedByKey}
            busy={busy}
            targetById={targetById}
            formatAgentsLabel={formatAgentsLabel}
            onToggleSkill={onToggleSkill}
            onToggleEntry={onToggleEntry}
            onTogglePaths={onTogglePaths}
          />
        ))}
      </div>

      <div className="lib-conflict-hint">
        {L("覆盖前先备份到 ", "Back up to ")}
        <code>{backupPath}</code>
        {L(
          "，再由猫咖管理。停止分发保留本地目录。",
          " before managing with Clowder. Stopping distribution keeps local directories.",
        )}
        {hasSharedDir && (
          <>
            <br />
            {L(
              "Antigravity 与 Agy 共用目录，一起处理。",
              "Antigravity and Agy share a directory and are handled together.",
            )}
          </>
        )}
        {allAgentsSelectedCount > 0 && (
          <>
            <br />
            <b>
              {L(
                `停止分发将把 ${allAgentsSelectedCount} 个技能从「全部」改为固定选择，新增 CLI 不再自动加入。`,
                `Stopping distribution switches ${allAgentsSelectedCount} skill(s) from "All" to a fixed selection; future CLIs won't be added automatically.`,
              )}
            </b>
          </>
        )}
      </div>

      {failedEntries.length > 0 && (
        <div className="lib-conflict-retry">
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={busy || selectedEntries.length > 0}
            onClick={() => onExecute(retryAction, failedEntries)}
          >
            {retryLabel}
          </button>
          <span className="lib-conflict-hint">
            {L("勾选后可改用其他操作", "Select items to run a different action")}
          </span>
        </div>
      )}

      <div className="lib-banner-line lib-conflict-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || selectedEntries.length === 0}
          onClick={() => onExecute("takeover", selectedEntries)}
        >
          {L(`备份并覆盖（${selectedEntries.length}）`, `Back up & overwrite (${selectedEntries.length})`)}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || selectedEntries.length === 0}
          onClick={() => onExecute("stop", selectedEntries)}
        >
          {L(`停止分发（${selectedEntries.length}）`, `Stop distributing (${selectedEntries.length})`)}
        </button>
        <span className="lib-conflict-count lib-conflict-push" aria-live="polite">
          {busy && pendingCount > 0
            ? L(`正在处理 ${pendingCount} 个目录…`, `Processing ${pendingCount} dir(s)...`)
            : L(
                `已选 ${selectedSkillCount} 个技能 · ${selectedEntries.length} 个目录`,
                `Selected ${selectedSkillCount} skill(s) · ${selectedEntries.length} dir(s)`,
              )}
        </span>
      </div>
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
