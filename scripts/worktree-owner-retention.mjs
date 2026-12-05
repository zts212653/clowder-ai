import { once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { captureOriginalsState } from './lib/worktree-original-state.mjs';
import { previewWorktreePolicy } from './lib/worktree-policy-preview.mjs';
import { parsePrSource, readPrTruth, worktreePrBinding } from './lib/worktree-pr.mjs';
import {
  actOnRegisteredQuarantine,
  belongsToQuarantineRepo,
  completeRecoveredQuarantine,
  quarantineRoot,
  readQuarantineRecords,
  reconcileOwnerQuarantineAction,
  registeredGitDirectory,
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

function registrations(repo) {
  const result = git(repo, ['worktree', 'list', '--porcelain']);
  if (!result.ok) throw new Error('worktree registrations unavailable');
  return parseWorktreePorcelain(result.out).slice(1);
}

function registeredLifecycle(linked, path, notice, expectedGitDir) {
  if (!linked.some((r) => !r.prunable && safeRealpath(r.path) === path && r.head === notice.head)) return null;
  if (expectedGitDir && registeredGitDirectory(path) !== expectedGitDir) return null;
  const lifecycle = lifecycleConfig(path, '--worktree');
  return lifecycle?.owner === notice.owner &&
    lifecycle.origin?.userId === notice.userId &&
    lifecycle.origin.threadId === notice.threadId &&
    worktreePrBinding(lifecycle, notice.head).sourceRef === notice.sourceRef
    ? lifecycle
    : null;
}

/** Observe an interrupted action under the same lock as the Git mutation. Never move or remove a checkout on replay. */
function observedOwnerAction(repo, root, record) {
  const { from, to, notice, pendingAction } = record;
  if (notice.path !== from || dirname(dirname(to)) !== root || basename(to) !== basename(from)) return null;
  const linked = registrations(repo);
  const expectedGitDir = pendingAction.gitDir ?? record.gitDir;
  if (lstatSync(to, { throwIfNoEntry: false })) {
    if (safeRealpath(to) === to && registeredLifecycle(linked, to, notice, expectedGitDir)) return 'aborted';
    return null;
  }
  if (linked.some((r) => resolve(r.path) === to)) return null;
  if (pendingAction.action === 'restore') {
    if (safeRealpath(from) !== from || !registeredLifecycle(linked, from, notice, expectedGitDir)) return null;
    if (!expectedGitDir && linked.some((r) => safeRealpath(r.path) !== from && possibleLegacyOwner(r, notice)))
      return null;
    return 'done';
  }
  return purgeObserved(repo, record, linked) ? 'done' : null;
}

function purgeObserved(repo, record, linked) {
  if (!belongsToQuarantineRepo(record, repo)) return false;
  const metadata = record.pendingAction.gitDir ?? record.gitDir;
  if (metadata) {
    return (
      dirname(metadata) === join(safeRealpath(repo), '.git', 'worktrees') &&
      !lstatSync(metadata, { throwIfNoEntry: false })
    );
  }
  // Legacy intents lack the Git admin directory. Leave an occupied origin or a possible moved checkout unresolved.
  if (lstatSync(record.from, { throwIfNoEntry: false })) return false;
  return !linked.some((r) => possibleLegacyOwner(r, record.notice));
}

function possibleLegacyOwner(registration, notice) {
  if (registration.prunable) return true;
  const lifecycle = lifecycleConfig(registration.path, '--worktree');
  return (
    !lifecycle ||
    (lifecycle.owner === notice.owner &&
      lifecycle.origin?.userId === notice.userId &&
      lifecycle.origin.threadId === notice.threadId)
  );
}

function currentRows(repo, userId, action, pendingOnly = false) {
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  const records = [
    ...readQuarantineRecords(root, { details: true, activeOnly: true, includePending: pendingOnly }).values(),
  ]
    .filter((r) => belongsToQuarantineRepo(r, repo))
    .filter((r) => r.notice?.userId && (r.notice.userId === userId || (pendingOnly && userId === undefined)))
    .filter((r) => (pendingOnly ? r.state === 'pending' : action.action === 'list' || r.txn === action.id));
  if (!records.length) return [];
  const linked = registrations(repo);
  return records.flatMap((record) => {
    const { notice, from, to } = record;
    if (
      typeof notice.path !== 'string' ||
      notice.path !== from ||
      (pendingOnly && lstatSync(from, { throwIfNoEntry: false })) ||
      !existsSync(to) ||
      safeRealpath(to) !== to ||
      dirname(dirname(to)) !== root ||
      basename(to) !== basename(from)
    )
      return [];
    const lifecycle = registeredLifecycle(linked, to, notice, record.gitDir);
    if (!lifecycle) return [];
    return [{ repo, root, record, lifecycle }];
  });
}

/** Rebuild the normal History/list receipt without moving or deleting any files again. */
export function reconcileWorktreeQuarantines(repo, userId) {
  let reconciled = 0;
  for (const { root, record } of currentRows(repo, userId, { action: 'list' }, true)) {
    if (completeRecoveredQuarantine(root, record)) reconciled++;
  }
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  const records = readQuarantineRecords(root, { details: true, activeOnly: true, includePending: true });
  for (const record of records.values()) {
    if (!record.pendingAction || !record.notice?.userId || (userId !== undefined && userId !== record.notice.userId))
      continue;
    if (!belongsToQuarantineRepo(record, repo)) continue;
    if (reconcileOwnerQuarantineAction(root, record, (current) => observedOwnerAction(repo, root, current)))
      reconciled++;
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
  const rows = repos.flatMap((repo) => {
    reconcileWorktreeQuarantines(repo, userId);
    return currentRows(repo, userId, action);
  });
  const owned = async ({ repo, record }) => {
    const state = await readOwnerState(record.notice.threadId, userId, repo, record.from);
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
  return actOnRegisteredQuarantine({
    ...row,
    userId,
    action: action.action,
    validate: () => {
      const [current] = currentRows(row.repo, userId, action);
      return current
        ? validateOwnerAction(current, action, { owned, readPr, now, cwdProbe })
        : { reason: 'item-unavailable' };
    },
  });
}

async function validateOwnerAction(row, action, { owned, readPr, now, cwdProbe }) {
  const state = await owned(row);
  if (!state || state.pinned || state.working) return { reason: 'owner-protected' };
  const { record, repo } = row;
  if (action.action === 'purge' && !purgeMergeCurrent(row, readPr)) return { reason: 'merge-unverified' };
  // Eligible purges have no ignored originals. Fence their directories across the remaining observations.
  const originals = action.action === 'purge' ? captureOriginalsState({ path: record.to }, { originals: [] }) : null;
  // All workspace and Git observations for the action follow the last asynchronous account read.
  const final = await owned(row);
  if (!final || final.pinned || final.working) return { reason: 'owner-protected' };
  if (action.action === 'purge' && final.shared) return { reason: 'shared-worktree' };
  const currentRefs = () => (cwdProbe ? cwdProbe() : process.platform === 'win32' ? null : processRefs());
  const occupancy = (refs) =>
    process.platform === 'win32' && !cwdProbe ? windowsWorktreeBusy(record.to) : isBusy(record.to, refs);
  const refs = currentRefs();
  const busy = occupancy(refs);
  if (busy !== false) return { reason: busy ? 'in-use' : 'process-probe-unknown' };
  const facts = planReapEntry(record.to, { repo, now, cwdProbe: () => refs, readOwnerState: () => final });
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
  const finalBusy = occupancy(currentRefs());
  if (finalBusy !== false) return { reason: finalBusy ? 'in-use' : 'process-probe-unknown' };
  return { originals };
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
