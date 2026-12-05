import { basename } from 'node:path';
import { quarantineMergedNotice } from '../worktree-notice-quarantine.mjs';
import { worktreeInventory } from './worktree-inventory.mjs';
import { mergedWorktreeNotices } from './worktree-merged-notices.mjs';

export async function previewWorktreePolicy({ repos, userId, retain, readOwnerState, now, cwdProbe, readPr }) {
  const projects = [];
  const selected = [];
  const manual = [];
  for (const repo of repos) {
    const owned = worktreeInventory(repo, { now }).filter((row) => row.lifecycle?.origin?.userId === userId);
    const { notices, unknown } = mergedWorktreeNotices(repo, owned, { now, readPr, all: true });
    const byPath = new Map(notices.map((notice) => [notice.path, notice]));
    const failed = new Set(unknown.map(({ path }) => path));
    const decisions = [];
    for (const row of owned) {
      const path = row.path;
      const name = basename(path);
      const notice = byPath.get(path);
      if (!notice || failed.has(path)) {
        decisions.push({
          path,
          name,
          decision: row.prunable ? 'missing' : 'verify',
          reason: row.prunable ? 'worktree-missing' : (row.retentionStatus ?? 'merge-unverified'),
        });
        continue;
      }
      const result = await quarantineMergedNotice({
        repo,
        notice,
        now,
        cwdProbe,
        readPr,
        inspectOnly: true,
        readOwnerState: () => readOwnerState(notice.threadId, userId, repo, path),
      });
      const activity =
        result.lastActivityAt === undefined
          ? {}
          : { lastActivityAt: result.lastActivityAt, activitySource: result.activitySource };
      decisions.push(
        result.eligible
          ? { path, name, decision: 'eligible', ...activity, reason: 'merged-idle' }
          : { path, name, decision: 'keep', ...activity, reason: result.reason ?? 'already-isolated' },
      );
    }
    const eligible = decisions
      .filter(({ decision }) => decision === 'eligible')
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.path.localeCompare(b.path));
    eligible.forEach((row, index) => {
      const notice = byPath.get(row.path);
      const candidate = { repo, itemId: notice.key, notice };
      row.isolationId = notice.key;
      manual.push(candidate);
      row.decision = index < retain ? 'keep' : 'isolate';
      if (index < retain) row.reason = 'retained-by-count';
      else selected.push(candidate);
    });
    projects.push({ projectPath: repo, decisions });
  }
  return { retain, projects, selected, manual };
}
