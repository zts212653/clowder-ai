#!/usr/bin/env node
/** The existing lifecycle sweep may finish a verified merged checkout; it never impersonates its owner. */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { completedMergedNoticeRelease, mergedNoticeKey, releasedNoticeKey } from './lib/worktree-merged-notices.mjs';
import { validateOrigin } from './lib/worktree-origin.mjs';
import { parsePrSource, prBaseTrackingRef, readPrTruth, worktreePrBinding } from './lib/worktree-pr.mjs';
import { quarantineRoot } from './lib/worktree-quarantine.mjs';
import { isAncestor, lifecycleConfig, safeRealpath } from './lib/worktree-reaper-probes.mjs';
import { automaticReleasePaused, reconcileAutomaticReleases } from './lib/worktree-release-transactions.mjs';
import { retentionStatus } from './lib/worktree-retention.mjs';
import { finishWorktree } from './worktree-finish.mjs';
import { priorQuarantine } from './worktree-notice-quarantine.mjs';
import { reconcileWorktreeQuarantines } from './worktree-owner-retention.mjs';
import { mainRepoFrom } from './worktree-reaper.mjs';

export function retireMergedWorktree({ repo, path, head, sourceRef, threadId, userId, owner, noticeKey, ...probes }) {
  if (!/^[0-9a-f]{40,64}$/.test(head ?? '')) throw new Error('exact expected HEAD required');
  if (noticeKey !== undefined && !/^worktree:[0-9a-f]{64}$/.test(noticeKey)) throw new Error('invalid notice key');
  const { repository } = parsePrSource(sourceRef);
  const identity = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (identity !== repository) throw new Error('PR does not belong to the checkout repository');
  path = safeRealpath(resolve(path));
  // Inventory can race an explicit owner finish. Consume its actual completed receipt
  // before turning a now-missing checkout into another busy/cleanup responsibility.
  const completed =
    noticeKey &&
    completedMergedNoticeRelease(
      repo,
      { path, head, sourceRef, threadId, userId, owner, key: noticeKey, observedAt: Date.now() },
      { readPr: probes.readPr ?? readPrTruth },
    );
  if (completed)
    return {
      ...completed,
      mergedPr: sourceRef,
      key: releasedNoticeKey(repo, {
        from: path,
        head,
        owner,
        mergedPr: sourceRef,
        mergedAt: completed.mergedAt,
        archivePath: completed.archivePath,
      }),
    };
  if (automaticReleasePaused(repo, path, head))
    throw new Error('automatic release paused after an interrupted or failed attempt; owner finish required');
  if (
    noticeKey &&
    existsSync(path) &&
    priorQuarantine(quarantineRoot(dirname(safeRealpath(repo))), {
      path,
      head,
      owner,
      threadId,
      userId,
      sourceRef,
      key: noticeKey,
    })
  )
    throw new Error('restored-worktree');
  const lifecycle = lifecycleConfig(path, '--worktree');
  let mergedAt;
  const releaseGuard = (entry) => {
    const origin = entry.lifecycle.origin;
    validateOrigin(origin);
    if (!origin || origin.threadId !== threadId || origin.userId !== userId || entry.lifecycle.owner !== owner)
      throw new Error('automatic release origin changed');
    if (
      noticeKey &&
      noticeKey !== mergedNoticeKey(repo, path, head, owner, sourceRef, mergedAt, entry.lifecycle.createdAt)
    )
      throw new Error('automatic release checkout generation changed');
    if (origin.role === 'alpha') throw new Error('Alpha requires explicit owner finish');
    const binding = worktreePrBinding(entry.lifecycle, entry.head);
    if (binding.sourceRef !== sourceRef)
      throw new Error(`automatic release PR association unverified: ${binding.reason ?? 'different PR source'}`);
    const retention = retentionStatus(entry.lifecycle, probes.now);
    if (retention && (retention !== 'retention-expired' || entry.lifecycle.retention.head !== entry.head))
      throw new Error(`automatic release protected: ${retention}`);
  };
  const receipt = finishWorktree({
    ...probes,
    repo,
    path,
    owner,
    sourceRef: lifecycle?.retention?.sourceRef ?? sourceRef,
    mergedPr: sourceRef,
    expectedHead: head,
    actor: 'worktree-lifecycle',
    authorizationRef: sourceRef,
    releaseGuard,
    readPr: (ref) => {
      const truth = (probes.readPr ?? readPrTruth)(ref);
      mergedAt = truth.mergedAt;
      if (
        truth.state === 'MERGED' &&
        truth.sourceRef === ref &&
        truth.commits?.includes(head) &&
        isAncestor(repo, truth.mergedAt, prBaseTrackingRef(repo, truth)) !== true
      ) {
        execFileSync(
          'git',
          [
            '-c',
            'maintenance.auto=false',
            '-c',
            'gc.auto=0',
            '-C',
            repo,
            'fetch',
            '--no-tags',
            '--recurse-submodules=no',
            'origin',
            `+refs/heads/${truth.baseRef}:refs/remotes/origin/${truth.baseRef}`,
          ],
          {
            timeout: 30000,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          },
        );
      }
      return truth;
    },
  });
  return {
    ...receipt,
    key: releasedNoticeKey(repo, {
      from: path,
      head,
      owner,
      mergedPr: sourceRef,
      mergedAt: receipt.mergedAt,
      archivePath: receipt.archivePath,
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    if (
      ['--reconcile', '--reconcile-quarantines'].includes(mode) &&
      process.argv.length >= 4 &&
      process.argv.length <= 5
    ) {
      const repo = mainRepoFrom(process.argv[3]);
      const userId = process.argv[4];
      // Connected repositories can recover prior quarantine receipts without entering automatic release.
      const result =
        mode === '--reconcile' ? reconcileAutomaticReleases(repo, { userId }) : { reconciled: 0, warnings: [] };
      result.reconciled += reconcileWorktreeQuarantines(repo, userId);
      console.log(JSON.stringify(result));
    } else {
      const [repoPath, path, head, sourceRef, threadId, userId, owner, noticeKey, ...extra] = process.argv.slice(2);
      if (!repoPath || !path || extra.length)
        throw new Error('usage: worktree-retire-merged repo path head pr thread user owner');
      console.log(
        JSON.stringify(
          retireMergedWorktree({
            repo: mainRepoFrom(repoPath),
            path,
            head,
            sourceRef,
            threadId,
            userId,
            owner,
            noticeKey,
          }),
        ),
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
