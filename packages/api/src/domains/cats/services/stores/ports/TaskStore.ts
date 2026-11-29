import { DeploymentWaitTaskMap } from './deployment-wait/projection-index.js';
import type { DeploymentWaitAudit } from './deployment-wait/recovery-facts.js';
import type { AttachEntrustedWorkArtifactInput } from './EntrustedWorkArtifactEvidence.js';
import { advanceEntrustedTaskAuthority } from './EntrustedWorkRevision.js';
import { admitEntrustedTaskInMemory } from './TaskEntrustedAdmission.js';
import { reconcilePluginWaitTaskMutation, replaceTaskPluginWait } from './TaskPluginWait.js';
import { matchesTaskProbeSource, type TaskProbeSource } from './TaskProbeSource.js';
import type { ReplacePluginWaitInput } from './TaskStoreContract.js';
/**
 * Task Store (毛线球)
 * 内存实现，Map-based，有界 (MAX=500)。
 *
 * #320: Unified model — added kind/subjectKey/automationState support.
 * ID 使用 generateSortableId 保证天然有序。
 */

import type {
  AutomationState,
  CreateTaskInput,
  DevelopmentScopeV1,
  ManagedWorkBinding,
  TaskItem,
  TaskKind,
  UpdateTaskInput,
} from '@cat-cafe/shared';
import {
  type TypedWaitRegistration,
  type TypedWaitRegistrationSnapshot,
} from '../../../../ball-custody/TypedWaitRegistration.js';
import type { DevelopmentWorkTransition } from './DevelopmentWorkTransition.js';
import {
  advanceOrdinaryTaskAssignment,
  mutateOrdinaryTask,
  type OrdinaryTaskMutation,
  type OrdinaryTaskMutationResult,
} from './OrdinaryTaskMutation.js';
import { mergeTaskAutomationState } from './TaskAutomationState.js';
import {
  type EntrustedTaskDataControllerTransition,
  type EntrustedTaskDataControllerTransitionResult,
  transitionEntrustedTaskDataController,
} from './TaskDataControllerTransition.js';
import { reconcileDeploymentWaitTaskMutation } from './TaskDeploymentWaitState.js';
import { TaskDevelopmentWorkStore } from './TaskDevelopmentWorkStore.js';
import { TaskEntrustedWorkMutationStore } from './TaskEntrustedWorkMutationStore.js';
import { createGenericTaskItem } from './TaskItemFactory.js';
import { TaskManagedWorkRegistrationStore } from './TaskManagedWorkRegistrationStore.js';
import { evictTaskForAdmission } from './TaskStoreCapacity.js';
import {
  type AdmitEntrustedWorkStoreInput,
  type AdmitEntrustedWorkStoreResult,
  assertEntrustedWorkGenericDeletionAllowed,
  assertEntrustedWorkGenericUpdateAllowed,
  assertEntrustedWorkGenericUpsertAllowed,
  assertGenericTaskSubjectNamespaceAllowed,
  type CloseEntrustedWorkStoreInput,
  type CloseEntrustedWorkStoreResult,
  createTaskSubjectAlreadyExistsError,
  type ITaskStore,
  isEntrustedWorkSubjectKey,
  type ReplaceAutomationStateIfGenerationInput,
  type ReplaceDeploymentWaitIfGenerationInput,
  type TaskMutationWriteFence,
  TaskPageCursorExpiredError,
  type TaskSubjectUpsertCondition,
  type UpdateEntrustedWorkStoreInput,
  type UpdateEntrustedWorkStoreResult,
} from './TaskStoreContract.js';
import { assertTaskSubjectSnapshot, buildSubjectTaskUpdate } from './TaskSubjectUpsert.js';
import { TaskWaitMutationStore } from './TaskWaitMutationStore.js';

export type { ITaskStore } from './TaskStoreContract.js';
export {
  assertSubjectUpdateOwnership,
  createSubjectOwnershipConflict,
  isSubjectOwnershipConflictError,
  SUBJECT_OWNERSHIP_CONFLICT_CODE,
} from './TaskSubjectOwnership.js';

const MAX_TASKS = 500;

/**
 * In-memory task store with bounded capacity.
 * #320: Extended with kind/subject indexes.
 */
export class TaskStore implements ITaskStore {
  mutateOrdinaryTask(
    command: OrdinaryTaskMutation,
    writeFence?: TaskMutationWriteFence,
  ): OrdinaryTaskMutationResult | Promise<OrdinaryTaskMutationResult> {
    const apply = () => {
      const result = mutateOrdinaryTask(this.tasks.get(command.taskId) ?? null, command, Date.now());
      if (result.kind === 'updated') this.tasks.set(command.taskId, result.task);
      return result;
    };
    return writeFence ? Promise.resolve(writeFence.assertCurrent()).then(apply) : apply();
  }
  private readonly waitRegistrations = new Map<string, TypedWaitRegistration>();
  private tasks = new DeploymentWaitTaskMap((id) => this.waitRegistrations.get(id) ?? null);
  /** subject_key → taskId reverse index */
  private subjectIndex: Map<string, string> = new Map();
  private readonly developmentWork = new TaskDevelopmentWorkStore(this.tasks, this.subjectIndex, () =>
    this.evictDoneIfNeeded(),
  );
  findDevelopmentWork(userId: string, scope: DevelopmentScopeV1): TaskItem[] {
    return this.developmentWork.find(userId, scope);
  }
  transitionDevelopmentWork(input: DevelopmentWorkTransition) {
    return this.developmentWork.transition(input);
  }
  hasDevelopmentSource(query: import('./DevelopmentWorkTransition.js').DevelopmentSourceQuery) {
    return this.developmentWork.hasSource(query);
  }
  private readonly managedWorkRegistration: TaskManagedWorkRegistrationStore;
  private readonly waitMutations: TaskWaitMutationStore;
  private readonly entrustedWorkMutations: TaskEntrustedWorkMutationStore;
  private readonly maxTasks: number;

  constructor(options?: { maxTasks?: number }) {
    this.maxTasks = options?.maxTasks ?? MAX_TASKS;
    this.managedWorkRegistration = new TaskManagedWorkRegistrationStore({
      getBySubject: (subjectKey) => this.getBySubject(subjectKey),
      getById: (taskId) => this.tasks.get(taskId),
      upsertBySubject: (input) => this.upsertBySubject(input),
    });
    this.waitMutations = new TaskWaitMutationStore(this.tasks, this.waitRegistrations, this.managedWorkRegistration);
    this.entrustedWorkMutations = new TaskEntrustedWorkMutationStore(this.tasks);
  }

  transitionEntrustedTaskDataController(
    input: EntrustedTaskDataControllerTransition,
  ): EntrustedTaskDataControllerTransitionResult;
  transitionEntrustedTaskDataController(
    input: EntrustedTaskDataControllerTransition,
    writeFence: TaskMutationWriteFence,
  ): Promise<EntrustedTaskDataControllerTransitionResult>;
  transitionEntrustedTaskDataController(
    input: EntrustedTaskDataControllerTransition,
    writeFence?: TaskMutationWriteFence,
  ): EntrustedTaskDataControllerTransitionResult | Promise<EntrustedTaskDataControllerTransitionResult> {
    const apply = () => {
      const result = transitionEntrustedTaskDataController(this.tasks.get(input.taskId) ?? null, input);
      if (result.kind === 'bound' || result.kind === 'revoked') this.tasks.set(input.taskId, result.task);
      return result;
    };
    return writeFence ? Promise.resolve(writeFence.assertCurrent()).then(apply) : apply();
  }

  create(input: CreateTaskInput): TaskItem {
    const subjectKey = input.subjectKey;
    if (subjectKey) {
      assertGenericTaskSubjectNamespaceAllowed(subjectKey);
      const existingId = this.subjectIndex.get(subjectKey);
      if (existingId) {
        if (this.tasks.has(existingId)) {
          throw createTaskSubjectAlreadyExistsError(subjectKey);
        }
        this.subjectIndex.delete(subjectKey);
      }
    }

    this.evictDoneIfNeeded();

    const task = createGenericTaskItem(input);

    this.tasks.set(task.id, task);
    if (task.subjectKey) {
      this.subjectIndex.set(task.subjectKey, task.id);
    }
    return task;
  }

  get(taskId: string): TaskItem | null {
    return this.tasks.get(taskId) ?? null;
  }

  replacePluginWait(taskId: string, input: ReplacePluginWaitInput): TaskItem | null {
    const task = this.tasks.get(taskId);
    const updated = task ? replaceTaskPluginWait(task, input) : null;
    if (updated) this.tasks.set(taskId, updated);
    return updated;
  }

  getWaitRegistration(taskId: string): TypedWaitRegistrationSnapshot | null {
    const task = this.tasks.get(taskId);
    return task ? structuredClone({ task, receipt: this.waitRegistrations.get(taskId) ?? null }) : null;
  }

  getBySubject(subjectKey: string): TaskItem | null {
    const taskId = this.subjectIndex.get(subjectKey);
    if (!taskId) return null;
    return this.tasks.get(taskId) ?? null;
  }

  upsertBySubject(input: CreateTaskInput, condition?: TaskSubjectUpsertCondition): TaskItem {
    const sk = input.subjectKey;
    if (!sk) {
      if (condition) throw new Error('Conditional subject upsert requires a subject key');
      return this.create(input);
    }

    this.assertGenericUpsertSubjectAllowed(sk);

    const existingId = this.subjectIndex.get(sk);
    if (condition) assertTaskSubjectSnapshot(sk, existingId ? (this.tasks.get(existingId) ?? null) : null, condition);
    if (!existingId) return this.create(input);
    const existing = this.tasks.get(existingId);
    if (!existing) {
      this.subjectIndex.delete(sk);
      return this.create(input);
    }

    return this.updateExistingSubjectTask(sk, existing, input);
  }

  private assertGenericUpsertSubjectAllowed(subjectKey: string): void {
    if (!isEntrustedWorkSubjectKey(subjectKey)) return;
    const existingId = this.subjectIndex.get(subjectKey);
    const existing = existingId ? this.tasks.get(existingId) : undefined;
    if (existing) assertEntrustedWorkGenericUpsertAllowed(existing);
    assertGenericTaskSubjectNamespaceAllowed(subjectKey);
  }

  private updateExistingSubjectTask(subjectKey: string, existing: TaskItem, input: CreateTaskInput): TaskItem {
    const reconciled = buildSubjectTaskUpdate(subjectKey, existing, input);
    this.tasks.set(existing.id, reconciled);
    return reconciled;
  }

  upsertBySubjectWithManagedWorkBinding(input: CreateTaskInput, binding: ManagedWorkBinding): TaskItem {
    return this.managedWorkRegistration.upsert(input, binding);
  }

  listDueDeploymentWaitRecovery(limit = 100, now = Date.now()): TaskItem[] {
    return this.tasks.due(limit, now);
  }
  listDeploymentWaitProjectionCandidates(): TaskItem[] {
    return this.tasks.candidates();
  }
  listDeploymentWaitAuditCandidates(limit = 100, now = Date.now()): DeploymentWaitAudit[] {
    return this.tasks.audits(limit, now);
  }
  ackDeploymentWaitAudit(entry: DeploymentWaitAudit): boolean {
    return this.tasks.ack(entry);
  }
  failDeploymentWaitAudit(entry: DeploymentWaitAudit, now: number): void {
    this.tasks.failAudit(entry, now);
  }
  finishDeploymentWaitRecovery(task: TaskItem, now: number, failed: boolean): void {
    this.tasks.finishLive(task, now, failed);
  }
  getDeploymentWaitRecoveryFacts(id: string) {
    return this.tasks.recoveryFacts(id);
  }

  listByKind(kind: TaskKind): TaskItem[] {
    const result: TaskItem[] = [];
    for (const task of this.tasks.values()) {
      if (task.kind === kind) {
        result.push(task);
      }
    }
    result.sort((a, b) => a.id.localeCompare(b.id));
    return result;
  }

  listByRegistrationBefore(
    kind: TaskKind,
    startedAt: number,
    limit: number,
    after?: { timestamp: number; id: string },
  ) {
    const tasks = this.listByKind(kind)
      .filter((task) => {
        if (!after) return task.createdAt <= startedAt;
        return task.createdAt < after.timestamp || (task.createdAt === after.timestamp && task.id < after.id);
      })
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    const page = tasks.slice(0, limit);
    const last = page.at(-1);
    return {
      tasks: page,
      ...(last && tasks.length > page.length ? { nextCursor: { id: last.id, timestamp: last.createdAt } } : {}),
    };
  }

  patchAutomationState(taskId: string, patch: Partial<AutomationState>): TaskItem | null {
    const existing = this.tasks.get(taskId);
    if (!existing) return null;

    const updated = advanceEntrustedTaskAuthority(existing, {
      ...existing,
      automationState: mergeTaskAutomationState(existing.automationState, patch),
      updatedAt: Date.now(),
    });
    this.tasks.set(taskId, updated);
    return updated;
  }

  bindManagedWorkBinding(taskId: string, binding: ManagedWorkBinding): ManagedWorkBinding | null {
    return this.managedWorkRegistration.bind(taskId, binding);
  }

  getManagedWorkBinding(taskId: string): ManagedWorkBinding | null {
    return this.managedWorkRegistration.get(taskId);
  }

  admitEntrustedWork(input: AdmitEntrustedWorkStoreInput): AdmitEntrustedWorkStoreResult {
    return admitEntrustedTaskInMemory(this.tasks, this.subjectIndex, input, () => this.evictDoneIfNeeded());
  }

  closeEntrustedWork(taskId: string, input: CloseEntrustedWorkStoreInput): CloseEntrustedWorkStoreResult;
  closeEntrustedWork(
    taskId: string,
    input: CloseEntrustedWorkStoreInput,
    writeFence: TaskMutationWriteFence,
  ): Promise<CloseEntrustedWorkStoreResult>;
  closeEntrustedWork(
    taskId: string,
    input: CloseEntrustedWorkStoreInput,
    writeFence?: TaskMutationWriteFence,
  ): CloseEntrustedWorkStoreResult | Promise<CloseEntrustedWorkStoreResult> {
    const apply = () => {
      const result = this.entrustedWorkMutations.close(taskId, input);
      if (result.kind === 'closed') this.developmentWork.closed(result.task);
      return result;
    };
    return writeFence ? Promise.resolve(writeFence.assertCurrent()).then(apply) : apply();
  }

  updateEntrustedWork(taskId: string, input: UpdateEntrustedWorkStoreInput): UpdateEntrustedWorkStoreResult;
  updateEntrustedWork(
    taskId: string,
    input: UpdateEntrustedWorkStoreInput,
    writeFence: TaskMutationWriteFence,
  ): Promise<UpdateEntrustedWorkStoreResult>;
  updateEntrustedWork(
    taskId: string,
    input: UpdateEntrustedWorkStoreInput,
    writeFence?: TaskMutationWriteFence,
  ): UpdateEntrustedWorkStoreResult | Promise<UpdateEntrustedWorkStoreResult> {
    const apply = () => this.entrustedWorkMutations.update(taskId, input);
    return writeFence ? Promise.resolve(writeFence.assertCurrent()).then(apply) : apply();
  }

  attachEntrustedWorkArtifactEvidence(taskId: string, input: AttachEntrustedWorkArtifactInput) {
    return this.entrustedWorkMutations.attachArtifact(taskId, input);
  }

  replaceAutomationStateIfGeneration(taskId: string, input: ReplaceAutomationStateIfGenerationInput): TaskItem | null {
    return this.waitMutations.replaceAutomationStateIfGeneration(taskId, input);
  }

  replaceDeploymentWaitIfGeneration(taskId: string, input: ReplaceDeploymentWaitIfGenerationInput): TaskItem | null {
    return this.waitMutations.replaceDeploymentWaitIfGeneration(taskId, input);
  }

  update(taskId: string, input: UpdateTaskInput): TaskItem | null {
    const existing = this.tasks.get(taskId);
    if (!existing) return null;
    assertEntrustedWorkGenericUpdateAllowed(existing);

    const updated: TaskItem = {
      ...existing,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.ownerCatId !== undefined ? { ownerCatId: input.ownerCatId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.why !== undefined ? { why: input.why } : {}),
      ...(input.automationState !== undefined ? { automationState: input.automationState } : {}),
      ...(input.probe !== undefined ? { probe: input.probe } : {}),
      ...(input.resolveMode !== undefined ? { resolveMode: input.resolveMode } : {}),
      // Generic task move support: callers that change threadId own the UX contract.
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      // F193-E1 P1-4: allow patching dispatchGate
      ...(input.dispatchGate !== undefined ? { dispatchGate: input.dispatchGate } : {}),
      updatedAt: Date.now(),
    };

    const reconciled = advanceOrdinaryTaskAssignment(
      existing,
      reconcilePluginWaitTaskMutation(
        existing,
        reconcileDeploymentWaitTaskMutation(existing, updated, { statusIsExplicit: input.status !== undefined }),
      ),
    );
    this.tasks.set(taskId, reconciled);
    return reconciled;
  }

  completeProbeIfCurrent(taskId: string, source: TaskProbeSource): TaskItem | null {
    const current = this.tasks.get(taskId);
    return current && matchesTaskProbeSource(current, source) ? this.update(taskId, { status: 'done' }) : null;
  }

  updateIfThreadId(taskId: string, expectedThreadId: string, input: UpdateTaskInput): TaskItem | null {
    const existing = this.tasks.get(taskId);
    if (!existing) return null;
    if (existing.threadId !== expectedThreadId) return null;
    return this.update(taskId, input);
  }

  listByThread(threadId: string): TaskItem[] {
    const result: TaskItem[] = [];
    for (const task of this.tasks.values()) {
      if (task.threadId === threadId) {
        result.push(task);
      }
    }
    result.sort((a, b) => a.id.localeCompare(b.id));
    return result;
  }

  listByThreadPage(
    threadId: string,
    limit: number,
    afterId?: string,
  ): { tasks: TaskItem[]; scannedCount: number; nextCursor?: string } {
    const tasks = this.listByThread(threadId);
    const cursor = afterId ? tasks.findIndex((task) => task.id === afterId) : -1;
    if (afterId && cursor < 0) throw new TaskPageCursorExpiredError('Works task cursor expired');
    const page = tasks.slice(cursor + 1, cursor + 1 + limit);
    return {
      tasks: page,
      scannedCount: page.length,
      ...(cursor + 1 + page.length < tasks.length ? { nextCursor: page.at(-1)?.id } : {}),
    };
  }

  delete(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    assertEntrustedWorkGenericDeletionAllowed(task);
    this.deleteTask(taskId, task);
    return true;
  }

  deleteByThread(threadId: string): number {
    const owned = [...this.tasks.values()].filter((task) => task.threadId === threadId);
    owned.forEach(assertEntrustedWorkGenericDeletionAllowed);
    let count = 0;
    for (const [id, task] of this.tasks) {
      if (task.threadId === threadId) {
        this.deleteTask(id, task);
        count++;
      }
    }
    return count;
  }

  get size(): number {
    return this.tasks.size;
  }

  private evictDoneIfNeeded(): void {
    evictTaskForAdmission(
      this.tasks,
      this.maxTasks,
      (id, task) => this.deleteTask(id, task),
      (task) => this.tasks.hasRecoveryResponsibility(task.id),
    );
  }

  private deleteTask(taskId: string, task?: TaskItem): void {
    if (task?.subjectKey) this.subjectIndex.delete(task.subjectKey);
    this.managedWorkRegistration.delete(taskId);
    this.waitRegistrations.delete(taskId);
    this.tasks.delete(taskId);
  }
}
