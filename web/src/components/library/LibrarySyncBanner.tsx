import { useMemo, useState } from "react";
import {
  api,
  type LibraryProblem,
  type LibrarySkillConflictAction,
  type LibrarySkillConflictResolution,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { OtherSyncErrorsCard } from "./OtherSyncErrorsCard";
import {
  SkillConflictBatchCard,
  buildConflictEntry,
  type SkillConflictEntry,
  type SkillConflictRowGroup,
} from "./SkillConflictCard";
import {
  collectFailedConflictMap,
  nextConflictRetryState,
  type ConflictRetryState,
} from "./conflictResolveState";
import {
  PROBLEM_CODE_SKILL_UNMANAGED,
  libraryBackupHint,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface LibrarySyncBannerProps {
  data: LibraryViewData;
  problems: LibraryProblem[];
  busy: boolean;
  isSkillsTab: boolean;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (view: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
}

function splitLibraryProblems(problems: LibraryProblem[]) {
  const conflicts: SkillConflictEntry[] = [];
  const otherProblems: LibraryProblem[] = [];
  for (const p of problems) {
    if (p.code === PROBLEM_CODE_SKILL_UNMANAGED && p.item) {
      conflicts.push(buildConflictEntry(p));
    } else {
      otherProblems.push(p);
    }
  }
  return { conflicts, otherProblems };
}

function summarizeBatchResolve(
  action: LibrarySkillConflictAction,
  results: LibrarySkillConflictResolution[],
  backupCount: number,
  backupPaths: string[],
  remainingCount: number,
  formatAgents: (ids: string[]) => string,
  L: <T>(zh: T, en: T) => T,
): LibraryNotice {
  const okCount = results.filter((r) => r.status === "ok").length;
  const failedCount = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped");
  const verb = action === "stop" ? L("已停止分发", "Stopped distributing") : L("已备份并覆盖", "Backed up & overwrote");
  const parts = [L(`${verb} ${okCount} 个目录`, `${verb} ${okCount} dir(s)`)];
  if (action === "stop" && okCount > 0) {
    parts.push(L("原目录已保留", "local dirs kept"));
  }
  if (action === "takeover" && backupCount > 0 && backupPaths.length > 0) {
    const sample = backupPaths[0].replace(/\\/g, "/");
    parts.push(L(`备份 ${backupCount} 处（${sample}）`, `${backupCount} backup(s) (${sample})`));
  }
  if (failedCount > 0) {
    parts.push(L(`失败 ${failedCount}`, `failed ${failedCount}`));
  }
  if (skipped.length > 0) {
    const first = skipped[0];
    parts.push(
      L(
        `跳过 ${skipped.length}（${first.name} / ${formatAgents(first.agents)}）`,
        `skipped ${skipped.length} (${first.name} / ${formatAgents(first.agents)})`,
      ),
    );
  }
  if (remainingCount === 0 && failedCount === 0) {
    parts.push(L("冲突已全部处理", "all conflicts resolved"));
  }
  return {
    kind: failedCount > 0 ? "warn" : "ok",
    text: parts.join(" · "),
  };
}

function buildConflictFilterOptions(
  conflicts: SkillConflictEntry[],
  targetById: Map<string, { name?: string }>,
  L: <T>(zh: T, en: T) => T,
) {
  const seen = new Map<string, string>();
  for (const entry of conflicts) {
    if (!seen.has(entry.groupKey)) {
      const label = entry.agents.map((id) => targetById.get(id)?.name ?? id).join(" / ");
      seen.set(entry.groupKey, label);
    }
  }
  return [
    { value: "all", label: L("全部 CLI", "All CLIs") },
    ...[...seen.entries()].map(([value, label]) => ({ value, label })),
  ];
}

function groupConflictRows(entries: SkillConflictEntry[]): SkillConflictRowGroup[] {
  const map = new Map<string, SkillConflictEntry[]>();
  for (const entry of entries) {
    const list = map.get(entry.skillName) ?? [];
    list.push(entry);
    map.set(entry.skillName, list);
  }
  return [...map.entries()].map(([skillName, list]) => ({ skillName, entries: list }));
}

function toggleKeyInSet(prev: Set<string>, key: string): Set<string> {
  const next = new Set(prev);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function LibrarySyncBanner({
  data,
  problems,
  busy,
  isSkillsTab,
  bannerRef,
  onDismiss,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: LibrarySyncBannerProps) {
  const { L } = useI18n();
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [filterAgent, setFilterAgent] = useState<string>("all");
  const [filterNotice, setFilterNotice] = useState<string>("");
  const [openSkills, setOpenSkills] = useState<Set<string>>(() => new Set());
  const [retryState, setRetryState] = useState<ConflictRetryState | null>(null);
  const [pendingCount, setPendingCount] = useState(0);

  const targetById = useMemo(() => new Map(data.targets.map((t) => [t.id, t])), [data.targets]);
  const skillByName = useMemo(() => new Map(data.skills.map((s) => [s.name, s])), [data.skills]);
  const { conflicts, otherProblems } = useMemo(() => splitLibraryProblems(problems), [problems]);
  const backupPath = libraryBackupHint(data.dir);

  const filterOptions = useMemo(
    () => buildConflictFilterOptions(conflicts, targetById, L),
    [conflicts, targetById, L],
  );
  const effectiveFilter = filterOptions.some((o) => o.value === filterAgent) ? filterAgent : "all";
  const visibleEntries = useMemo(
    () => (effectiveFilter === "all" ? conflicts : conflicts.filter((e) => e.groupKey === effectiveFilter)),
    [conflicts, effectiveFilter],
  );
  const rowGroups = useMemo(() => groupConflictRows(visibleEntries), [visibleEntries]);
  const totalSkills = useMemo(() => new Set(conflicts.map((e) => e.skillName)).size, [conflicts]);
  const hasSharedDir = useMemo(() => visibleEntries.some((e) => e.agents.length > 1), [visibleEntries]);
  const allAgentsSelectedCount = useMemo(() => {
    const names = new Set<string>();
    for (const entry of visibleEntries) {
      if (selectedKeys.has(entry.key) && skillByName.get(entry.skillName)?.allAgents) names.add(entry.skillName);
    }
    return names.size;
  }, [visibleEntries, selectedKeys, skillByName]);

  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const handleFilterChange = (nextAgent: string) => {
    const hadSelection = selectedKeys.size > 0;
    setFilterAgent(nextAgent);
    setSelectedKeys(new Set());
    setOpenSkills(new Set());
    setFilterNotice(hadSelection ? L("已切换筛选，勾选已清空", "Filter changed; selection cleared") : "");
  };

  const handleToggleSkill = (_skillName: string, entries: SkillConflictEntry[], checked: boolean) => {
    setFilterNotice("");
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      for (const entry of entries) {
        if (checked) next.add(entry.key);
        else next.delete(entry.key);
      }
      return next;
    });
  };

  const handleExecute = async (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => {
    if (entries.length === 0 || busy) return;
    setBusy(true);
    setPendingCount(entries.length);
    setNotice(null);
    setFilterNotice("");
    try {
      const res = await api.resolveLibrarySkillConflicts(
        action,
        entries.map((e) => ({ name: e.skillName, agents: e.agents })),
      );
      const nextProblems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
      applyView({ ...res.view, problems: nextProblems });
      const results = res.results ?? [];
      const failedByKey = collectFailedConflictMap(entries, results, L("操作失败", "Operation failed"));
      setRetryState(nextConflictRetryState({ ok: true, action, failedByKey }));
      setSelectedKeys(new Set());
      setFilterAgent("all");
      setOpenSkills(new Set());
      const remainingConflicts = (nextProblems ?? []).filter((p) => p.code === PROBLEM_CODE_SKILL_UNMANAGED && p.item).length;
      const backups = res.backups ?? [];
      const backupPaths = [...new Set(backups.map((b) => b.path).filter(Boolean))];
      setNotice(summarizeBatchResolve(action, results, backups.length, backupPaths, remainingConflicts, formatAgentsLabel, L));
    } catch (e) {
      setRetryState(nextConflictRetryState({ ok: false }));
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
      setPendingCount(0);
    }
  };

  if (isSkillsTab && conflicts.length > 0) {
    return (
      <div className="lib-conflict-stack">
        <SkillConflictBatchCard
          totalSkills={totalSkills}
          totalDirs={conflicts.length}
          visibleEntries={visibleEntries}
          rowGroups={rowGroups}
          filterAgent={effectiveFilter}
          filterOptions={filterOptions}
          filterNotice={filterNotice}
          selectedKeys={selectedKeys}
          openSkills={openSkills}
          failedByKey={retryState?.failedByKey ?? {}}
          lastAction={retryState?.action ?? null}
          allAgentsSelectedCount={allAgentsSelectedCount}
          hasSharedDir={hasSharedDir}
          backupPath={backupPath}
          busy={busy}
          pendingCount={pendingCount}
          targetById={targetById}
          bannerRef={bannerRef}
          onDismiss={onDismiss}
          onFilterChange={handleFilterChange}
          onToggleAllVisible={(checked) => {
            setFilterNotice("");
            setSelectedKeys(checked ? new Set(visibleEntries.map((e) => e.key)) : new Set());
          }}
          onToggleSkill={handleToggleSkill}
          onToggleEntry={(key) => {
            setFilterNotice("");
            setSelectedKeys((prev) => toggleKeyInSet(prev, key));
          }}
          onTogglePaths={(name) => setOpenSkills((prev) => toggleKeyInSet(prev, name))}
          onExecute={(action, entries) => void handleExecute(action, entries)}
        />
        <OtherSyncErrorsCard problems={otherProblems} targetById={targetById} busy={busy} onDismiss={onDismiss} runMutation={runMutation} />
      </div>
    );
  }

  return (
    <OtherSyncErrorsCard
      problems={otherProblems}
      targetById={targetById}
      busy={busy}
      bannerRef={bannerRef}
      onDismiss={onDismiss}
      runMutation={runMutation}
    />
  );
}
