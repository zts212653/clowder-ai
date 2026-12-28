import { useEffect, useRef } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, X } from "lucide-react";
import type {
  LibraryProblem,
  LibrarySkillConflictAction,
  LibraryTargetInfo,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon, dedupeBrandIconIds } from "./LibraryAgentIcons";
import { SelectField } from "../../ui/SelectField";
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
    if (ref.current) ref.current.indeterminate = mixed && !checked;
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
  const failedEntries = group.entries.filter((e) => Boolean(failedByKey[e.key]));

  const skillCheck = (
    <label className="lib-conflict-check lib-conflict-skill">
      <IndeterminateCheckbox
        checked={allChecked}
        mixed={mixed}
        disabled={busy}
        ariaLabel={group.skillName}
        onChange={(next) => onToggleSkill(group.skillName, group.entries, next)}
      />
      <span className="lib-conflict-ellipsis" title={group.skillName}>
        {group.skillName}
      </span>
    </label>
  );

  const pathToggle = (
    <button
      type="button"
      className={`lib-conflict-path-toggle${open ? " is-open" : ""}${!isSingle ? " lib-conflict-push" : ""}`}
      aria-expanded={open}
      onClick={() => onTogglePaths(group.skillName)}
    >
      <span>{open ? L("收起路径", "Hide paths") : L("查看路径", "Paths")}</span>
      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </button>
  );

  return (
    <div
      className={`lib-conflict-entry${isSingle ? " is-single" : ""}${isSingle && checkedCount > 0 ? " is-selected" : ""}`}
    >
      {isSingle ? (
        <div className="lib-conflict-line">
          {skillCheck}
          <span className="lib-conflict-brand">
            <EntryBrandIcons agentIds={group.entries[0].agents} targetById={targetById} />
            <span className="lib-conflict-ellipsis" title={formatAgentsLabel(group.entries[0].agents)}>
              {formatAgentsLabel(group.entries[0].agents)}
            </span>
          </span>
          {pathToggle}
        </div>
      ) : (
        <>
          <div className="lib-conflict-entry-head">
            {skillCheck}
            <span className="lib-conflict-meta-count">
              {checkedCount > 0
                ? L(`已选 ${checkedCount}/${group.entries.length}`, `${checkedCount}/${group.entries.length} selected`)
                : L(`${group.entries.length} 个目录`, `${group.entries.length} dirs`)}
            </span>
            {pathToggle}
          </div>

          <div className="lib-conflict-targets">
            {group.entries.map((entry) => {
              const label = formatAgentsLabel(entry.agents);
              const checked = selectedKeys.has(entry.key);
              return (
                <label
                  key={entry.key}
                  className={`lib-conflict-check lib-conflict-target${checked ? " is-checked" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => onToggleEntry(entry.key)}
                  />
                  <EntryBrandIcons agentIds={entry.agents} targetById={targetById} />
                  <span className="lib-conflict-ellipsis" title={label}>
                    {label}
                  </span>
                </label>
              );
            })}
          </div>
        </>
      )}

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

function ConflictCardFooter({
  backupPath,
  sharedGroups,
  allAgentsSelectedCount,
  selectedEntries,
  selectedSkillCount,
  failedEntries,
  lastAction,
  busy,
  pendingCount,
  onExecute,
}: {
  backupPath: string;
  sharedGroups: string[];
  allAgentsSelectedCount: number;
  selectedEntries: SkillConflictEntry[];
  selectedSkillCount: number;
  failedEntries: SkillConflictEntry[];
  lastAction: LibrarySkillConflictAction | null;
  busy: boolean;
  pendingCount: number;
  onExecute: (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => void;
}) {
  const { L } = useI18n();
  const retryAction: LibrarySkillConflictAction = lastAction === "stop" ? "stop" : "takeover";
  const retryLabel =
    retryAction === "stop"
      ? L(`重试停止分发（${failedEntries.length}）`, `Retry stop (${failedEntries.length})`)
      : L(`重试备份并覆盖（${failedEntries.length}）`, `Retry back up & overwrite (${failedEntries.length})`);

  return (
    <div className="lib-conflict-foot">
      <div className="lib-conflict-hint">
        {L("覆盖前先备份到", "Back up to ")}
        <code className="lib-conflict-code" title={backupPath}>
          {tildePath(backupPath)}
        </code>
        {L(
          "，再由猫咖管理；停止分发则保留本地目录。",
          " before Clowder manages them; stopping distribution keeps local directories.",
        )}
        {sharedGroups.length > 0 &&
          L(
            `${sharedGroups.join("、")} 共用目录，将一并处理。`,
            ` ${sharedGroups.join(", ")} share a directory and are handled together.`,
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
          className="btn primary btn-sm"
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
  const sharedGroups = [
    ...new Set(
      visibleEntries
        .filter((e) => e.agents.length > 1)
        .map((e) =>
          e.agents.map((id) => targetById.get(id)?.name ?? id).join(L(" 与 ", " and ")),
        ),
    ),
  ];

  return (
    <section ref={bannerRef} className="lib-card lib-conflict-card" tabIndex={-1}>
      <div className="lib-conflict-head">
        <AlertTriangle size={15} className="lib-warn-icon" />
        <b>{L("同名技能冲突", "Skill name conflicts")}</b>
        <span className="lib-conflict-meta-count">
          {L(`${totalSkills} 个技能 · ${totalDirs} 个目录`, `${totalSkills} skill(s) · ${totalDirs} dir(s)`)}
        </span>
        <button
          type="button"
          className="lib-icon-btn lib-conflict-push"
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={14} />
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
              {L(`全选当前 ${visibleEntries.length} 个目录`, `Select all ${visibleEntries.length} dir(s)`)}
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

      <ConflictCardFooter
        backupPath={backupPath}
        sharedGroups={sharedGroups}
        allAgentsSelectedCount={allAgentsSelectedCount}
        selectedEntries={selectedEntries}
        selectedSkillCount={selectedSkillCount}
        failedEntries={failedEntries}
        lastAction={lastAction}
        busy={busy}
        pendingCount={pendingCount}
        onExecute={onExecute}
      />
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
