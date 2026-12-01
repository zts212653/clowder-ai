import { once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { previewWorktreePolicy } from './lib/worktree-policy-preview.mjs';
import { parsePrSource, readPrTruth, worktreePrBinding } from './lib/worktree-pr.mjs';
import {
  actOnRegisteredQuarantine,
  completeRecoveredQuarantine,
  quarantineRoot,
  readQuarantineRecords,
} from './lib/worktree-quarantine.mjs';
import { classifyQuarantined, DEFAULT_POLICY, parseWorktreePorcelain } from './lib/worktree-reaper-core.mjs';
import {
  git,
  isAncestor,
  isBusy,
  lifecycleConfig,
  officialMergeRef,
  processRefs,
  safeRealpath,
} from './lib/worktree-reaper-probes.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';
import { quarantineMergedNotice } from './worktree-notice-quarantine.mjs';
import { planReapEntry } from './worktree-reaper.mjs';

function currentRows(repo, userId, action, pendingOnly = false) {
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  const records = [
    ...readQuarantineRecords(root, { details: true, activeOnly: true, includePending: pendingOnly }).values(),
  ]
    .filter((r) => r.notice?.userId && (r.notice.userId === userId || (pendingOnly && userId === undefined)))
    .filter((r) => (pendingOnly ? r.state === 'pending' : action.action === 'list' || r.txn === action.id));
  if (!records.length) return [];
  const registrations = git(repo, ['worktree', 'list', '--porcelain']);
  if (!registrations.ok) throw new Error('worktree registrations unavailable');
  const linked = parseWorktreePorcelain(registrations.out)
    .slice(1)
    .filter((r) => !r.prunable);
  return records.flatMap((record) => {
    const { notice, from, to } = record;
    if (
      typeof notice.path !== 'string' ||
      notice.path !== from ||
      (pendingOnly && lstatSync(from, { throwIfNoEntry: false })) ||
      !existsSync(to) ||
      safeRealpath(to) !== to ||
      dirname(dirname(to)) !== root ||
      basename(to) !== basename(from) ||
      !linked.some((r) => safeRealpath(r.path) === to && r.head === notice.head)
    )
      return [];
    const lifecycle = lifecycleConfig(to, '--worktree');
    if (
      lifecycle?.owner !== notice.owner ||
      lifecycle.origin?.userId !== notice.userId ||
      lifecycle.origin.threadId !== notice.threadId ||
      worktreePrBinding(lifecycle, notice.head).sourceRef !== notice.sourceRef
    )
      return [];
    return [{ repo, root, record, lifecycle }];
  });
}

/** Rebuild the normal History/list receipt without moving or deleting any files again. */
export function reconcileWorktreeQuarantines(repo, userId) {
  let reconciled = 0;
  for (const { root, record } of currentRows(repo, userId, { action: 'list' }, true)) {
    if (completeRecoveredQuarantine(root, record)) reconciled++;
  }
  return reconciled;
}

function purgeMergeCurrent({ repo, record, lifecycle }, readPr) {
  const { notice } = record;
  const { repository } = parsePrSource(notice.sourceRef);
  const target =
    repository === 'zts212653/clowder-ai' ? 'next' : repository === 'zts212653/clowder-ai-plugins' ? 'main' : null;
  const ref = officialMergeRef(repo);
  if (!target || !ref?.endsWith('/' + target)) return false;
  const proof = readPr(notice.sourceRef);
  return (
    proof.state === 'MERGED' &&
    proof.sourceRef === notice.sourceRef &&
    proof.baseRef === target &&
    proof.commits.includes(notice.head) &&
    isAncestor(repo, proof.mergedAt, ref) === true &&
    mergedNoticeKey(
      repo,
      notice.keyPath ?? record.from,
      notice.head,
      notice.owner,
      notice.sourceRef,
      proof.mergedAt,
      lifecycle.createdAt,
    ) === notice.key
  );
}

export async function ownerWorktreeRetention({
  repos,
  userId,
  action,
  readOwnerState,
  now = Date.now(),
  cwdProbe,
  readPr = readPrTruth,
}) {
  if (['preview', 'isolate-eligible', 'isolate-one'].includes(action.action)) {
    const preview =
      action.action === 'isolate-one'
        ? null
        : await previewWorktreePolicy({
            repos,
            userId,
            retain: action.retain,
            readOwnerState,
            now,
            cwdProbe,
            ...(readPr === readPrTruth ? {} : { readPr }),
          });
    if (action.action === 'preview') {
      return { retain: preview.retain, projects: preview.projects, manual: preview.manual };
    }
    const targets = action.action === 'isolate-one' ? [action.candidate] : preview.selected;
    const completed = [];
    for (const { repo, notice } of targets) {
      if (!repos.includes(repo) || notice.userId !== userId) return { reason: 'item-unavailable' };
      const result = await quarantineMergedNotice({
        repo,
        notice,
        now,
        cwdProbe,
        readPr,
        readOwnerState: () => readOwnerState(notice.threadId, userId, repo, notice.path),
      });
      if (result.kind === 'merged-quarantined') completed.push(result);
      else if (action.action === 'isolate-one') return { reason: result.reason ?? 'item-unavailable' };
    }
    return { completed };
  }
  const rows = repos.flatMap((repo) => currentRows(repo, userId, action));
  const owned = async ({ repo, record }) => {
    const state = await readOwnerState(record.notice.threadId, userId, repo);
    return state?.owned && state.userId === userId ? state : null;
  };
  if (action.action === 'list') {
    const items = [];
    for (const row of rows) {
      const { record } = row;
      if (!(await owned(row))) continue;
      items.push({
        id: record.txn,
        name: basename(record.from),
        originalPath: record.from,
        quarantinedAt: record.at,
        purgeAfter: new Date(Date.parse(record.at) + DEFAULT_POLICY.quarantineDays * 86_400_000).toISOString(),
      });
    }
    return { items };
  }
  const row = rows.length === 1 && rows[0];
  if (!row) return { reason: 'item-unavailable' };
  if (action.action !== 'restore' && (action.action !== 'purge' || action.confirmItemId !== action.id))
    return { reason: 'confirm-item' };
  const state = await owned(row);
  if (!state || state.pinned || state.working) return { reason: 'owner-protected' };
  const { record, repo, root } = row;
  if (action.action === 'purge' && !purgeMergeCurrent(row, readPr)) return { reason: 'merge-unverified' };
  const refs = cwdProbe ? cwdProbe() : process.platform === 'win32' ? null : processRefs();
  const busy = process.platform === 'win32' && !cwdProbe ? windowsWorktreeBusy(record.to) : isBusy(record.to, refs);
  if (busy !== false) return { reason: busy ? 'in-use' : 'process-probe-unknown' };
  const facts = planReapEntry(record.to, { repo, now, cwdProbe: () => refs, readOwnerState: () => state });
  if (
    !facts?.quarantined ||
    !facts.registered ||
    facts.locked ||
    facts.isMain ||
    facts.head !== record.notice.head ||
    facts.ledger.get(record.to)?.txn !== action.id
  )
    return { reason: 'item-unavailable' };
  if (action.action === 'purge') {
    const verdict = classifyQuarantined({ ...facts, busy }, DEFAULT_POLICY, now);
    if (verdict.verdict !== 'purge') return { reason: verdict.reason };
  } else if (
    safeRealpath(dirname(record.from)) !== dirname(record.from) ||
    lstatSync(record.from, { throwIfNoEntry: false })
  ) {
    return { reason: 'original-path-occupied' };
  }
  const final = await owned(row);
  if (!final || final.pinned || final.working) return { reason: 'owner-protected' };
  return actOnRegisteredQuarantine({ repo, root, record, userId, action: action.action });
}

if (parentPort && workerData?.mode === 'owner-retention') {
  const readOwnerState = async (threadId, userId, repo, path) => {
    const reply = once(parentPort, 'message');
    parentPort.postMessage({ type: 'owner-state', threadId, userId, repo, path });
    return (await reply)[0];
  };
  const result = await ownerWorktreeRetention({ ...workerData.options, readOwnerState });
  parentPort.postMessage({ type: 'result', result });
  parentPort.close();
}
