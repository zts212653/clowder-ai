import { randomBytes, randomUUID } from 'node:crypto';
import {
  WATCHER_SEALING_DEFAULT_THRESHOLD,
  WATCHER_SEALING_WINDOW_MS,
  type WatcherSealingDecision,
  type WatcherSealingState,
} from '@cat-cafe/shared';
import type { ShadowQualification } from '../shadow/watcher-shadow-study.js';
import { watcherThreadIsTreatment } from '../watcher-experiment-random.js';
import type { WatcherSealingStore } from './watcher-sealing-store.js';

export class WatcherSealingConflict extends Error {}
export class WatcherSealingStudy {
  constructor(
    readonly store: WatcherSealingStore,
    private readonly now: () => number = Date.now,
    private readonly seed: () => string = () => randomBytes(32).toString('hex'),
  ) {}
  view(state: WatcherSealingState | null) {
    if (!state) return null;
    const expired = state.endsAt !== undefined && this.now() >= state.endsAt;
    return {
      ...state,
      revision: state.controlRevision,
      ledgerRevision: state.revision,
      effectiveEnabled: state.enabled && !expired,
      expired,
    };
  }
  async update(userId: string, expected: number, patch: { enabled: boolean; thresholdTokens?: number }) {
    for (;;) {
      const old = await this.store.read(userId);
      if ((old?.controlRevision ?? 0) !== expected) throw new WatcherSealingConflict('设置已改变，请刷新后重试');
      const now = this.now();
      this.assertNotExpired(old, patch.enabled, now);
      const thresholdTokens = patch.thresholdTokens ?? old?.thresholdTokens ?? WATCHER_SEALING_DEFAULT_THRESHOLD;

      const next: WatcherSealingState = {
        ...(old ?? {
          v: 1,
          userId,
          studyId: randomUUID(),
          seed: this.seed(),
          createdAt: now,
          assignments: {},
          controlEvents: [],
        }),
        revision: (old?.revision ?? 0) + 1,
        controlRevision: expected + 1,
        enabled: patch.enabled,
        thresholdTokens,
        ...trialWindow(old, patch.enabled, now),
        controlEvents: [...(old?.controlEvents ?? []), { at: now, enabled: patch.enabled, thresholdTokens }],
      };
      if (await this.store.compareAndSwap(userId, old?.revision ?? 0, next)) return next;
    }
  }
  private assertNotExpired(state: WatcherSealingState | null, enabled: boolean, now: number) {
    if (enabled && state?.endsAt !== undefined && now >= state.endsAt)
      throw new WatcherSealingConflict('本轮对照已结束，分组和记录已保留');
  }
  async prepare(
    userId: string,
    threadId: string,
    qualify: () => Promise<ShadowQualification>,
  ): Promise<WatcherSealingDecision | undefined> {
    for (;;) {
      const state = await this.store.read(userId);
      const now = this.now();
      if (!state?.enabled || state.endsAt === undefined || now >= state.endsAt) return undefined;
      let assignment = state.assignments[threadId];
      if (!assignment) {
        const qualification = await qualify();
        if (qualification.threadId !== threadId) throw new Error('Sealing qualification changed thread');
        assignment = {
          ...qualification,
          assignedAt: now,
          group: watcherThreadIsTreatment(state.seed, qualification.stratum, threadId) ? 'sealing' : 'control',
        };
        const revision = state.revision;
        state.assignments[threadId] = assignment;
        state.revision++;
        if (!(await this.store.compareAndSwap(userId, revision, state))) continue;
      }
      return {
        studyId: state.studyId,
        controlRevision: state.controlRevision,
        group: assignment.group,
        thresholdTokens: state.thresholdTokens,
        admittedAt: now,
        endsAt: state.endsAt,
      };
    }
  }
}

function trialWindow(state: WatcherSealingState | null, enabled: boolean, now: number) {
  const startedAt = state?.startedAt ?? (enabled ? now : undefined);
  return startedAt === undefined ? {} : { startedAt, endsAt: startedAt + WATCHER_SEALING_WINDOW_MS };
}
