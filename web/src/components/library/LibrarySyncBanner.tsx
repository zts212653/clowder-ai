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
  applyView: (view: LibraryViewData) => void;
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
  const parts = [L(`${verb} ${okCount} 端`, `${verb} ${okCount} agent(s)`)];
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
  const [openSkills, setOpenSkills] = useState<Set<string>>(() => new Set());
  const [retryState, setRetryState] = useState<ConflictRetryState | null>(null);
  const [pendingCount, setPendingCount] = useState(0);

  const targetById = useMemo(() => new Map(data.targets.map((t) => [t.id, t])), [data.targets]);
  const allAgentsSkills = useMemo(
    () => new Set(data.skills.filter((s) => s.allAgents).map((s) => s.name)),
    [data.skills],
  );
  const { conflicts, otherProblems } = useMemo(() => splitLibraryProblems(problems), [problems]);
  const rowGroups = useMemo(() => groupConflictRows(conflicts), [conflicts]);
  const backupPath = libraryBackupHint(data.dir);

  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const handleExecute = async (action: LibrarySkillConflictAction, entries: SkillConflictEntry[]) => {
    if (entries.length === 0 || busy) return;
    setBusy(true);
    setPendingCount(entries.length);
    setNotice(null);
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
      const remainingConflicts = (nextProblems ?? []).filter((p) => p.code === PROBLEM_CODE_SKILL_UNMANAGED && p.item).length;
      if (remainingConflicts === 0) setOpenSkills(new Set());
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
          entries={conflicts}
          rowGroups={rowGroups}
          openSkills={openSkills}
          allAgentsSkills={allAgentsSkills}
          failedByKey={retryState?.failedByKey ?? {}}
          lastAction={retryState?.action ?? null}
          backupPath={backupPath}
          busy={busy}
          pendingCount={pendingCount}
          targetById={targetById}
          bannerRef={bannerRef}
          onDismiss={onDismiss}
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
