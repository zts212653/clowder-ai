import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { watcherThreadIsTreatment } from '../watcher-experiment-random.js';
import { WatcherShadowCoordinator } from './watcher-shadow-coordinator.js';
import { WatcherShadowInactive } from './watcher-shadow-effect.js';
import {
  WATCHER_SHADOW_WINDOW_MS,
  type WatcherShadowAssignment,
  type WatcherShadowCase,
  type WatcherShadowFirstIntent,
  type WatcherShadowState,
  watcherShadowEnrollmentOpen,
  watcherShadowSilences,
} from './watcher-shadow-policy.js';
import type { WatcherShadowStore } from './watcher-shadow-store.js';

export type ShadowQualification = Pick<
  WatcherShadowAssignment,
  | 'threadId'
  | 'stratum'
  | 'preWorkRounds'
  | 'preWorkRoundsAtLeast'
  | 'classification'
  | 'preWorkWindow'
  | 'preWorkInvocationIds'
>;
export class ShadowRevisionConflict extends Error {}

export type ShadowIntent = Omit<WatcherShadowFirstIntent, 'caseId' | 'occurredAt' | 'followupUntil'> & {
  payload: unknown;
  material: unknown;
};

export interface ShadowCaptureDecision {
  sealed: boolean;
  caseId?: string;
  captured?: boolean;
}
export type LockedShadowCapture = (
  intent: ShadowIntent | (() => Promise<ShadowIntent>),
  current?: () => boolean,
) => Promise<ShadowCaptureDecision>;

export class WatcherShadowStudy {
  private readonly coordinator = new WatcherShadowCoordinator();

  coordinate<T>(userId: string, threadId: string, operation: () => Promise<T>): Promise<T> {
    return this.coordinator.run(userId, threadId, operation);
  }

  startProvider<T>(
    userId: string,
    threadId: string,
    start: () => Promise<{ run: Promise<T> }>,
  ): Promise<{ run?: Promise<T>; heldCaseId?: string }> {
    return this.coordinate(userId, threadId, async () => {
      const state = await this.store.read(userId);
      if (watcherShadowSilences(state, threadId, this.now()))
        return { heldCaseId: state!.assignments[threadId]!.first!.caseId };
      return await start(); // Startup only: the stream is inside the returned object.
    });
  }

  async beginWriter(
    userId: string,
    threadId: string,
    setup: (capture: LockedShadowCapture) => Promise<ShadowCaptureDecision>,
  ) {
    const release = await this.coordinator.acquire(userId, threadId);
    let captured: ShadowCaptureDecision | undefined;
    let finished = false;
    const finish = async (status: number) => {
      if (finished) return;
      finished = true;
      try {
        if (captured?.captured && !captured.sealed && captured.caseId)
          await this.recordWriterReceipt(userId, threadId, captured.caseId, status);
      } finally {
        release();
      }
    };
    try {
      const result = await setup(async (intent, current = () => true) => {
        const result = await this.captureLocked(userId, threadId, intent, current);
        if (result.captured) captured = result;
        return result;
      });
      return { ...result, finish };
    } catch (error) {
      await finish(error instanceof WatcherShadowInactive ? 409 : 500);
      throw error;
    }
  }

  private async recordWriterReceipt(userId: string, threadId: string, caseId: string, httpStatus: number) {
    const record = await this.store.readCase(userId, caseId);
    if (!record) throw new Error('Shadow writer receipt has no captured case');
    const status =
      httpStatus >= 200 && httpStatus < 300
        ? 'accepted'
        : httpStatus >= 400 && httpStatus < 500
          ? 'not_accepted'
          : 'unverified';
    for (;;) {
      const state = await this.store.read(userId);
      if (!state) throw new Error('Shadow writer receipt has no study');
      const assignment = state.assignments[threadId];
      if (!assignment) throw new Error('Shadow writer receipt has no assignment');
      if (status === 'not_accepted' && assignment.first?.caseId === caseId) {
        (assignment.rejectedIntents ??= []).push(assignment.first);
        delete assignment.first;
      }
      const receipt = { status, httpStatus, at: this.now() } as const;
      const revision = state.revision++;
      if (await this.store.compareAndSwap(userId, revision, state, { ...record, receipt })) return;
    }
  }

  startMember<T>(userId: string, threadId: string, start: () => Promise<T>) {
    return this.coordinate(userId, threadId, async () => {
      const state = await this.store.read(userId);
      if (watcherShadowSilences(state, threadId, this.now()))
        return { heldCaseId: state!.assignments[threadId]!.first!.caseId };
      // Do not await the member: it must be able to submit its intent through this same queue.
      return { run: start() };
    });
  }

  constructor(
    readonly store: WatcherShadowStore,
    private readonly now: () => number = Date.now,
  ) {}

  currentTime(): number {
    return this.now();
  }

  async start(
    userId: string,
    qualifications: ShadowQualification[],
    options: {
      commandThreadIds: string[];
      exemptions: WatcherShadowState['exemptions'];
      seed?: string;
    },
  ): Promise<WatcherShadowState> {
    if (await this.store.read(userId))
      throw new ShadowRevisionConflict('A study already exists; toggle it without resetting records');
    const now = this.now();
    const state: WatcherShadowState = {
      v: 1,
      userId,
      studyId: randomUUID(),
      revision: 1,
      controlRevision: 1,
      enabled: true,
      seed: options.seed ?? randomBytes(32).toString('hex'),
      startedAt: now,
      enrollmentEndsAt: now + WATCHER_SHADOW_WINDOW_MS,
      assignments: {},
      exemptions: options.exemptions,
      commandThreadIds: options.commandThreadIds,
      controlEvents: [{ at: now, enabled: true }],
    };
    for (const qualification of qualifications) this.assign(state, qualification, now);
    if (!(await this.store.compareAndSwap(userId, 0, state))) throw new ShadowRevisionConflict('Study start raced');
    return state;
  }

  async toggle(userId: string, expectedRevision: number, enabled: boolean): Promise<WatcherShadowState> {
    const before = await this.store.read(userId);
    if (!before || before.controlRevision !== expectedRevision)
      throw new ShadowRevisionConflict('Read current experiment control revision first');
    // Off never waits. Reenabling old holds must not overtake their admitted writer/provider startup.
    const threads =
      enabled && !before.enabled
        ? Object.values(before.assignments)
            .filter((a) => a.group === 'shadow' && a.first && this.now() < a.first.followupUntil)
            .map((a) => a.threadId)
            .sort()
        : [];
    const releases: Array<() => void> = [];
    try {
      for (const threadId of threads) releases.push(await this.coordinator.acquire(userId, threadId));
      return await this.toggleControl(userId, expectedRevision, enabled);
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  private async toggleControl(userId: string, expectedRevision: number, enabled: boolean): Promise<WatcherShadowState> {
    for (;;) {
      const state = await this.store.read(userId);
      if (!state || state.controlRevision !== expectedRevision)
        throw new ShadowRevisionConflict('Read current experiment control revision first');
      const next = {
        ...state,
        revision: state.revision + 1,
        controlRevision: state.controlRevision + 1,
        enabled,
        controlEvents: [...state.controlEvents, { at: this.now(), enabled }],
      };
      if (await this.store.compareAndSwap(userId, state.revision, next)) return next;
    }
  }

  private assign(state: WatcherShadowState, qualification: ShadowQualification, now: number): void {
    if (
      state.assignments[qualification.threadId] ||
      state.exemptions.some((x) => x.threadId === qualification.threadId)
    )
      return;
    state.assignments[qualification.threadId] = {
      ...qualification,
      assignedAt: now,
      group: watcherThreadIsTreatment(state.seed, qualification.stratum, qualification.threadId) ? 'shadow' : 'normal',
    };
  }

  async prepare(userId: string, threadId: string, qualify: () => Promise<ShadowQualification>): Promise<boolean> {
    for (;;) {
      const state = await this.store.read(userId);
      if (!state?.enabled) return false;
      if (watcherShadowSilences(state, threadId, this.now())) return true;
      if (
        state.assignments[threadId] ||
        !watcherShadowEnrollmentOpen(state, this.now()) ||
        state.exemptions.some((x) => x.threadId === threadId)
      )
        return false;
      const qualification = await qualify();
      this.assign(state, qualification, this.now());
      const revision = state.revision++;
      if (await this.store.compareAndSwap(userId, revision, state)) return false;
    }
  }

  async silences(userId: string, threadId: string): Promise<boolean> {
    return watcherShadowSilences(await this.store.read(userId), threadId, this.now());
  }

  capture(
    userId: string,
    threadId: string,
    intent: ShadowIntent | (() => Promise<ShadowIntent>),
    isCurrent: () => boolean = () => true,
  ): Promise<ShadowCaptureDecision> {
    return this.coordinate(userId, threadId, () => this.captureLocked(userId, threadId, intent, isCurrent));
  }

  private async captureLocked(
    userId: string,
    threadId: string,
    intent: ShadowIntent | (() => Promise<ShadowIntent>),
    isCurrent: () => boolean,
  ): Promise<ShadowCaptureDecision> {
    const state = await this.store.read(userId);
    const assignment = state?.assignments[threadId];
    if (!state?.enabled || !assignment) return { sealed: false };
    if (assignment.first)
      return { sealed: watcherShadowSilences(state, threadId, this.now()), caseId: assignment.first.caseId };
    if (!isCurrent() || !watcherShadowEnrollmentOpen(state, this.now())) return { sealed: false };
    const material = typeof intent === 'function' ? await intent() : intent;
    return this.captureCurrent(userId, threadId, material, isCurrent);
  }

  private async captureCurrent(
    userId: string,
    threadId: string,
    intent: ShadowIntent,
    isCurrent: () => boolean,
  ): Promise<ShadowCaptureDecision> {
    for (;;) {
      const state = await this.store.read(userId);
      if (!state?.enabled || !isCurrent()) return { sealed: false };
      const assignment = state.assignments[threadId];
      if (!assignment) return { sealed: false };
      if (assignment.first)
        return { sealed: watcherShadowSilences(state, threadId, this.now()), caseId: assignment.first.caseId };
      const now = this.now();
      if (!watcherShadowEnrollmentOpen(state, now)) return { sealed: false };
      const { payload, material, ...metadata } = intent;
      const first: WatcherShadowFirstIntent = {
        ...metadata,
        caseId: createHash('sha256')
          .update(`${state.studyId}\n${threadId}\n${assignment.rejectedIntents?.length ?? 0}`)
          .digest('hex'),
        occurredAt: now,
        followupUntil: now + WATCHER_SHADOW_WINDOW_MS,
      };
      const record: WatcherShadowCase = {
        ...first,
        studyId: state.studyId,
        userId,
        threadId,
        group: assignment.group,
        stratum: assignment.stratum,
        payload,
        material,
        receipt: { status: assignment.group === 'shadow' ? 'sealed' : 'unverified', at: now },
      };
      assignment.first = first;
      if (Object.values(state.assignments).filter((x) => x.group === 'shadow' && x.first).length >= 30)
        state.enrollmentClosedAt = now;
      const revision = state.revision++;
      if (await this.store.compareAndSwap(userId, revision, state, record))
        return { sealed: assignment.group === 'shadow', caseId: first.caseId, captured: true };
    }
  }
}
