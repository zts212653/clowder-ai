/** Existing lifecycle sweep: finish merged idle checkouts, deliver expiry/results through History. */
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { formatWorktreeNotice, type WorktreeNotice, worktreeNoticeSchema } from '@cat-cafe/shared';
import { z } from 'zod';
import {
  type EngagementPolicyReader,
  readEngagementPolicy,
} from '../../domains/routing-context/ScarceSeatNotificationPolicy.js';
import { pathsEqual } from '../../utils/project-path.js';
import type { DeliverOpts } from '../scheduler/types.js';
import { runOwnerWorktreeRetention } from './plugin-worktree-retention.js';
import { runWorktreeQuarantine, type WorktreeOwnerState } from './run-worktree-quarantine.js';

const execute = promisify(execFile);
const routineHolds = new Set([
  'recently-active',
  'owner-pinned',
  'active-task',
  'different-owner',
  'locked',
  'in-use',
  'outside-automatic-policy',
  'restored-worktree',
]);
const noticeSchema = worktreeNoticeSchema.omit({ version: true, ownerAction: true }).extend({
  key: z.string().regex(/^worktree:[0-9a-f]{64}$/),
  threadId: z
    .string()
    .regex(/^thread_[A-Za-z0-9_-]+$/)
    .max(200),
  userId: z.string().min(1).max(2000),
  head: z.string().nullable(),
});
const resultSchema = z.object({
  version: z.literal(1),
  notices: z.array(z.unknown()).max(10000),
  unroutable: z.array(z.object({ path: z.string(), reason: z.string() })),
  unknownPrQueries: z.array(z.object({ path: z.string(), reason: z.string() })).optional(),
});
const releaseSchema = z.object({
  key: z.string().regex(/^worktree:[0-9a-f]{64}$/),
  state: z.literal('released'),
  storageDisposition: z.literal('removed'),
  path: z.string(),
  owner: z.string(),
  head: z.string(),
  mergedPr: z.string(),
  archivePath: z.string(),
  restore: z.string(),
});
interface Deps {
  repoRoot: string;
  scriptRoot: string;
  getThread: (id: string) => Promise<{ createdBy: string; deletedAt?: number | null } | null>;
  readOwnerState?: (
    threadId: string,
    userId: string,
    repo: string,
    path?: string,
  ) => Promise<WorktreeOwnerState | null>;
  repoRoots?: () => Promise<string[]>;
  ownerUserId?: string;
  quarantineUserId?: string;
  isOwnerAvailable: (id: string) => boolean;
  getEngagementPolicy?: EngagementPolicyReader;
  deliver: (opts: DeliverOpts) => Promise<string>;
  warn: (message: string) => void;
  queryEnv?: NodeJS.ProcessEnv;
  isolationPolicy?: () => Promise<{ retain: number; automatic: boolean; revision: number } | undefined>;
  deploymentRepo?: () => Promise<string | undefined>;
}

export class WorktreeNoticeService {
  private inFlight: Promise<number> | undefined;
  private stopped = false;
  private controller: AbortController | undefined;
  private timers: ReturnType<typeof setTimeout>[] = [];
  constructor(private readonly deps: Deps) {}

  start(): void {
    if (this.timers.length || this.stopped) return;
    const run = () => {
      void this.sweep();
    };
    const startup = setTimeout(run, 30000);
    const periodic = setInterval(run, 5 * 60 * 1000);
    startup.unref();
    periodic.unref();
    this.timers = [startup, periodic];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.controller?.abort();
    await this.inFlight;
  }

  async sweep(): Promise<number> {
    if (this.stopped || this.inFlight) return 0;
    this.inFlight = this.run().catch((error: unknown) => {
      if (!this.stopped) this.deps.warn(`worktree notice scan failed: ${String(error)}`);
      return 0;
    });
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async release(notice: z.infer<typeof noticeSchema>, signal: AbortSignal, repo: string) {
    if (notice.kind === 'merged-removed') {
      return releaseSchema.parse({
        ...notice,
        state: 'released',
        storageDisposition: 'removed',
        mergedPr: notice.sourceRef,
      });
    }
    if (notice.kind === 'merged-quarantined' && notice.archivePath && notice.restore) {
      return {
        ...notice,
        kind: 'merged-quarantined' as const,
        archivePath: notice.archivePath,
        restore: notice.restore,
      };
    }
    if (notice.kind !== 'merged-unfinished' || !notice.head) return undefined;
    const request = { ...notice, head: notice.head };
    if (!this.usesQuarantine(notice.userId)) {
      return this.finishMergedWorktree(request, signal, repo);
    }
    const receipt = await runWorktreeQuarantine(
      repo,
      this.deps.scriptRoot,
      request,
      () => this.deps.readOwnerState?.(notice.threadId, notice.userId, repo, notice.path) ?? Promise.resolve(null),
      signal,
      this.deps.queryEnv,
    );
    if ('reason' in receipt) return receipt;
    if (
      receipt.path !== notice.path ||
      receipt.head !== notice.head ||
      receipt.owner !== notice.owner ||
      receipt.sourceRef !== notice.sourceRef ||
      receipt.userId !== notice.userId ||
      receipt.threadId !== notice.threadId
    )
      throw new Error('automatic quarantine receipt mismatch');
    return receipt;
  }

  private usesQuarantine(userId: string): boolean {
    return userId === this.deps.ownerUserId && userId === this.deps.quarantineUserId;
  }

  private async finishMergedWorktree(
    notice: z.infer<typeof noticeSchema> & { head: string },
    signal: AbortSignal,
    repo: string,
  ) {
    // Production supplies account state; callers without it retain the existing Git and process checks.
    if (this.deps.readOwnerState) {
      const state = await this.deps.readOwnerState(notice.threadId, notice.userId, repo);
      if (!state?.owned) return { reason: 'different-owner' };
      if (state.pinned) return { reason: 'owner-pinned' };
      if (state.working) return { reason: 'active-task' };
    }
    try {
      const { stdout } = await execute(
        process.execPath,
        [
          join(this.deps.scriptRoot, 'scripts/worktree-retire-merged.mjs'),
          repo,
          notice.path,
          notice.head,
          notice.sourceRef,
          notice.threadId,
          notice.userId,
          notice.owner,
          notice.key,
        ],
        {
          cwd: this.deps.scriptRoot,
          timeout: 120000,
          maxBuffer: 2 * 1024 * 1024,
          signal,
          env: { ...process.env, ...this.deps.queryEnv, GIT_OPTIONAL_LOCKS: '0' },
        },
      );
      const receipt = releaseSchema.parse(JSON.parse(stdout));
      if (
        receipt.path !== notice.path ||
        receipt.head !== notice.head ||
        receipt.owner !== notice.owner ||
        receipt.mergedPr !== notice.sourceRef
      )
        throw new Error('automatic release receipt mismatch');
      return receipt;
    } catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '') : '';
      const reason = (stderr.trim() || String(error)).split('\n').at(-1)?.trim().slice(0, 2000);
      if (reason && routineHolds.has(reason)) return { reason };
      this.deps.warn(`automatic release not verified (${notice.key}): ${String(error)}`);
      return { reason: reason || 'automatic release not verified' };
    }
  }

  private ownerFollowUp(owner: string, needsOwner: boolean): WorktreeNotice['ownerAction'] {
    if (!needsOwner) return undefined;
    // Historical ownership alone is not consent to wake an unavailable or scarce seat.
    const policy = this.deps.getEngagementPolicy ?? readEngagementPolicy;
    return this.deps.isOwnerAvailable(owner) && policy(owner)?.quota !== 'weekly_subscription_scarce'
      ? 'queued'
      : 'unavailable';
  }

  private async deliver(
    notice: z.infer<typeof noticeSchema>,
    signal: AbortSignal,
    repo: string,
    announceOnly = false,
  ): Promise<number> {
    if (this.deps.ownerUserId && notice.userId !== this.deps.ownerUserId) return 0;
    const thread = await this.deps.getThread(notice.threadId);
    if (this.stopped) return 0;
    if (!thread || thread.deletedAt || thread.createdBy !== notice.userId) {
      this.deps.warn(`worktree notice origin mismatch: ${notice.key}`);
      return 0;
    }
    const outcome = announceOnly ? undefined : await this.release(notice, signal, repo);
    if (outcome && 'reason' in outcome && outcome.reason && routineHolds.has(outcome.reason)) return 0;
    const release = outcome && 'archivePath' in outcome ? outcome : undefined;
    if (this.stopped) return 0;
    const defaultFollowUp =
      !announceOnly &&
      !this.usesQuarantine(notice.userId) &&
      (notice.kind === 'merged-unfinished' || notice.kind === 'merged-retirement-blocked');
    const needsOwner = !release && (notice.kind.startsWith('retention-') || defaultFollowUp);
    const ownerAction = this.ownerFollowUp(notice.owner, needsOwner);
    const display = worktreeNoticeSchema.parse({
      ...notice,
      version: 1,
      ...(release
        ? {
            kind: 'kind' in release ? release.kind : 'merged-removed',
            archivePath: release.archivePath,
            restore: release.restore,
          }
        : {}),
      ...(outcome && 'reason' in outcome ? { reason: outcome.reason } : {}),
      ownerAction,
    });
    await this.deps.deliver({
      threadId: notice.threadId,
      userId: notice.userId,
      idempotencyKey: release?.key ?? (ownerAction ? `${notice.key}:owner-${ownerAction}-v1` : notice.key),
      ...(ownerAction === 'queued'
        ? {
            targetCatId: notice.owner,
            sourceCategory: 'scheduled' as const,
            privateContent: `${formatWorktreeNotice(display)}\n\n这是原工位资产的责任续办。请核对原工位和关联任务，登记仍在使用的原因及保留期限，保全未提交的内容。已合入工位按账号选定的回收方式处理，隔离项的永久清理由用户逐项确认。在原任务记录实际处置结果。`,
          }
        : {}),
      source: {
        connector: 'worktree-lifecycle',
        label: '工位通知',
        icon: 'settings',
        meta: { worktreeNotice: display },
      },
      content: formatWorktreeNotice(display),
    });
    return 1;
  }

  private async run(): Promise<number> {
    const controller = new AbortController();
    this.controller = controller;
    const roots = this.deps.repoRoots ? await this.deps.repoRoots() : [this.deps.repoRoot];
    const deployment = this.deps.deploymentRepo ? await this.deps.deploymentRepo() : resolve(this.deps.repoRoot);
    let delivered = 0;
    for (const repo of new Set(roots)) {
      if (controller.signal.aborted) break;
      try {
        delivered += await this.scanRepo(
          repo,
          controller.signal,
          Boolean(deployment && pathsEqual(resolve(repo), deployment)),
        );
      } catch (error) {
        if (!this.stopped) this.deps.warn(`worktree notice scan failed: ${String(error)}`);
      }
    }
    return delivered;
  }

  private async scanRepo(repo: string, signal: AbortSignal, deployment: boolean): Promise<number> {
    const recovery = await execute(
      process.execPath,
      [
        join(this.deps.scriptRoot, 'scripts/worktree-retire-merged.mjs'),
        deployment ? '--reconcile' : '--reconcile-quarantines',
        repo,
        ...(this.deps.ownerUserId ? [this.deps.ownerUserId] : []),
      ],
      {
        cwd: this.deps.scriptRoot,
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
        env: { ...process.env, ...this.deps.queryEnv, GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    const recoveryResult = z
      .object({ reconciled: z.number(), warnings: z.array(z.object({ path: z.string(), reason: z.string() })) })
      .parse(JSON.parse(recovery.stdout));
    if (recoveryResult.warnings.length)
      this.deps.warn('interrupted worktree release needs manual recovery; automatic retries paused');
    const { stdout } = await execute(
      process.execPath,
      [
        join(this.deps.scriptRoot, 'scripts/worktree-inventory.mjs'),
        '--repo',
        repo,
        ...(deployment ? ['--notices', '--merged'] : ['--quarantine-notices']),
      ],
      {
        cwd: this.deps.scriptRoot,
        timeout: 60000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
        env: { ...process.env, ...this.deps.queryEnv, GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    const result = resultSchema.parse(JSON.parse(stdout));
    if (result.unknownPrQueries?.length)
      this.deps.warn(`${result.unknownPrQueries.length} PR subjects could not be verified; checkouts remain untouched`);
    if (result.unroutable.length)
      this.deps.warn(
        `${result.unroutable.length} worktree expiry facts lack verified thread provenance; inventory retains the paths for maintenance`,
      );
    let delivered = 0;
    const policy = deployment ? await this.deps.isolationPolicy?.() : undefined;
    const isolatedPaths = new Set<string>();
    if (policy?.automatic && this.deps.ownerUserId && this.deps.readOwnerState) {
      const completed = await runOwnerWorktreeRetention({
        scriptRoot: this.deps.scriptRoot,
        repos: [repo],
        userId: this.deps.ownerUserId,
        action: { action: 'isolate-eligible', retain: policy.retain },
        readOwnerState: this.deps.readOwnerState,
        assertCurrent: async () => {
          signal.throwIfAborted();
          const current = await this.deps.isolationPolicy?.();
          if (!current?.automatic || current.revision !== policy.revision)
            throw new Error('Worktree isolation policy changed');
        },
      });
      if ('completed' in completed) {
        for (const receipt of completed.completed) {
          const parsed = noticeSchema.safeParse(receipt);
          if (parsed.success) {
            isolatedPaths.add(parsed.data.path);
            delivered += await this.deliver(parsed.data, signal, repo);
          }
        }
      }
    }
    for (const raw of result.notices) {
      const parsed = noticeSchema.safeParse(raw);
      if (!parsed.success) {
        this.deps.warn('invalid worktree notice; check provenance in inventory');
        continue;
      }
      const notice = parsed.data;
      const announceOnly = Boolean(policy && notice.kind === 'merged-unfinished');
      if (announceOnly && isolatedPaths.has(notice.path)) continue;
      if (this.stopped) break;
      try {
        delivered += await this.deliver(notice, signal, repo, announceOnly);
      } catch (error) {
        this.deps.warn(`worktree notice delivery failed (${notice.key}): ${String(error)}`);
      }
    }
    return delivered;
  }
}
