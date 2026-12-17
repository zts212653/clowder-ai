import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { mergedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { parsePrSource, readPrTruth, worktreePrBinding } from './lib/worktree-pr.mjs';
import {
  belongsToQuarantineRepo,
  moveToQuarantine,
  quarantineRoot,
  readQuarantineRecords,
} from './lib/worktree-quarantine.mjs';
import { classifyEntry, DEFAULT_POLICY } from './lib/worktree-reaper-core.mjs';
import { isAncestor, latestTrackedWriteMs, officialMergeRef, safeRealpath } from './lib/worktree-reaper-probes.mjs';
import { latestIgnoredWriteMs } from './lib/worktree-reaper-risk.mjs';
import { windowsWorktreeBusy } from './lib/worktree-windows-occupancy.mjs';
import { planReapEntry } from './worktree-reaper.mjs';

const quarantineKey = (key) => 'worktree:' + createHash('sha256').update(`quarantine:${key}`).digest('hex');

/** Completed moves replay through the same durable History key after a lost delivery. */
export function quarantinedNotices(repo) {
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  return [...readQuarantineRecords(root, { details: true }).values()].flatMap((record) => {
    const n = record.notice;
    if (
      !n ||
      !belongsToQuarantineRepo(record, repo) ||
      n.path !== record.from ||
      existsSync(record.from) ||
      !existsSync(record.to)
    )
      return [];
    return [
      { ...n, key: quarantineKey(n.key), kind: 'merged-quarantined', archivePath: record.to, restore: record.restore },
    ];
  });
}

export function priorQuarantine(repo, { path, head, owner, threadId, userId, sourceRef, key }) {
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  return [...readQuarantineRecords(root, { details: true }).values()].find((r) => {
    const n = r.notice;
    return (
      n?.key === key &&
      belongsToQuarantineRepo(r, repo) &&
      r.from === path &&
      n.userId === userId &&
      n.threadId === threadId &&
      n.head === head &&
      n.sourceRef === sourceRef &&
      n.owner === owner
    );
  });
}

/** Only this PR-bound checkout may move; Git inspection stays off the API event loop. */
export async function quarantineMergedNotice({
  repo,
  notice,
  readOwnerState,
  readPr = readPrTruth,
  now = Date.now(),
  cwdProbe,
  inspectOnly = false,
}) {
  const { head, owner, threadId, userId, sourceRef, key } = notice;
  // Git enumerates the long Windows name even when TEMP or the notice used an 8.3 parent.
  const path = join(safeRealpath(dirname(notice.path)), basename(notice.path));
  const recentWrite = (lastActivityAt) =>
    lastActivityAt && now - lastActivityAt <= DEFAULT_POLICY.mergedIdleDays * 86_400_000
      ? { reason: 'recently-active', lastActivityAt, activitySource: 'worktree-file' }
      : null;
  const keepWithActivity = ({ reason, risk }) =>
    (reason === 'preserved-git-state' && /^ignored=[1-9]/.test(risk) && recentWrite(latestIgnoredWriteMs(path))) || {
      reason,
    };
  const root = quarantineRoot(dirname(safeRealpath(repo)));
  const prior = priorQuarantine(repo, { ...notice, path });
  if (prior) {
    if (existsSync(path)) return { reason: 'restored-worktree' };
    if (!existsSync(prior.to)) return { reason: 'quarantine-location-changed' };
    return {
      ...notice,
      kind: 'merged-quarantined',
      key: quarantineKey(key),
      archivePath: prior.to,
      restore: prior.restore,
    };
  }
  const official = officialMergeRef(repo);
  const { repository } = parsePrSource(sourceRef);
  const target =
    repository === 'zts212653/clowder-ai' ? 'next' : repository === 'zts212653/clowder-ai-plugins' ? 'main' : null;
  if (!target || !official?.endsWith(`/${target}`)) return { reason: 'merge-unverified' };
  const protectOwnerActivity = (ownerState) => {
    if (ownerState?.shared) return { reason: 'shared-worktree' };
    if (
      Number.isFinite(ownerState?.lastActiveAt) &&
      now - ownerState.lastActiveAt <= DEFAULT_POLICY.mergedIdleDays * 86400000
    )
      return { reason: 'recently-active', lastActivityAt: ownerState.lastActiveAt, activitySource: 'conversation' };
  };
  const state = await readOwnerState();
  const held = protectOwnerActivity(state);
  if (held) return held;
  const nativeWindows = process.platform === 'win32' && !cwdProbe;
  const opts = {
    repo,
    automatic: true,
    now,
    cwdProbe: nativeWindows ? () => null : cwdProbe,
  };
  const inspect = (checkOccupancy, snapshot) => {
    const facts = planReapEntry(path, { ...opts, readOwnerState: () => snapshot });
    if (!nativeWindows || !facts || facts.quarantined || !facts.registered) return facts;
    // Evaluate inexpensive rejection reasons first. This provisional pass never moves an entry.
    const eligible = classifyEntry({ ...facts, busy: false }, undefined, now);
    if (!checkOccupancy || eligible.verdict !== 'quarantine') return { ...facts, ...eligible };
    const observed = { ...facts, busy: windowsWorktreeBusy(path) };
    return { ...observed, ...classifyEntry(observed, undefined, now) };
  };
  const entry = inspect(false, state);
  if (!entry || entry.quarantined || entry.head !== head || entry.lifecycle?.owner !== owner)
    return { reason: 'origin-changed' };
  const origin = entry.lifecycle.origin;
  if (
    !origin ||
    origin.role === 'alpha' ||
    origin.threadId !== threadId ||
    origin.userId !== userId ||
    worktreePrBinding(entry.lifecycle, head).sourceRef !== sourceRef
  )
    return { reason: 'origin-changed' };
  if (entry.verdict !== 'quarantine') return keepWithActivity(entry);
  const truth = readPr(sourceRef);
  if (
    truth.sourceRef !== sourceRef ||
    truth.state !== 'MERGED' ||
    truth.baseRef !== target ||
    !truth.commits.includes(head) ||
    isAncestor(repo, truth.mergedAt, official) !== true ||
    key !== mergedNoticeKey(repo, notice.path, head, owner, sourceRef, truth.mergedAt, entry.lifecycle.createdAt)
  )
    return { reason: 'merge-unverified' };
  const ownerState = await readOwnerState();
  const currentHold = protectOwnerActivity(ownerState);
  if (currentHold) return currentHold;
  const checked = inspect(true, ownerState);
  if (!checked || checked.head !== head || !isDeepStrictEqual(checked.lifecycle, entry.lifecycle))
    return { reason: 'origin-changed' };
  if (checked.verdict !== 'quarantine') return keepWithActivity(checked);
  const writtenAt = latestTrackedWriteMs(path);
  if (writtenAt === null) return { reason: 'idle-unknown' };
  const activeWrite = recentWrite(writtenAt);
  if (activeWrite) return activeWrite;
  if (inspectOnly) {
    const activity = [
      { lastActivityAt: now - checked.idleDays * 86_400_000, activitySource: 'checkout' },
      { lastActivityAt: writtenAt, activitySource: 'worktree-file' },
      { lastActivityAt: ownerState?.lastActiveAt ?? 0, activitySource: 'conversation' },
    ].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
    return { eligible: true, ...activity };
  }
  const to = moveToQuarantine({
    repo,
    root,
    entry: { ...checked, notice: { ...notice, path, ...(notice.path !== path && { keyPath: notice.path }) } },
  });
  const record = readQuarantineRecords(root, { details: true }).get(to);
  if (!record) throw new Error('quarantine completion record unavailable');
  return { ...notice, kind: 'merged-quarantined', key: quarantineKey(key), archivePath: to, restore: record.restore };
}

if (parentPort && workerData?.mode === 'quarantine-merged-notice') {
  const readOwnerState = async () => {
    const reply = once(parentPort, 'message');
    parentPort.postMessage({ type: 'owner-state' });
    return (await reply)[0];
  };
  const result = await quarantineMergedNotice({ ...workerData.options, readOwnerState });
  parentPort.postMessage({ type: 'result', result });
  parentPort.close();
}
