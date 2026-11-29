import type {
  AutomationState,
  CreateTaskInput,
  DeploymentWaitStateV1,
  DevelopmentScopeV1,
  EntrustedWorkV1,
  ManagedWorkBinding,
  PluginWaitState,
  TaskItem,
  TaskKind,
  UpdateTaskInput,
} from '@cat-cafe/shared';
import type {
  TypedWaitRegistration,
  TypedWaitRegistrationSnapshot,
} from '../../../../ball-custody/TypedWaitRegistration.js';
import type {
  DevelopmentSourceQuery,
  DevelopmentWorkResult,
  DevelopmentWorkTransition,
} from './DevelopmentWorkTransition.js';
import type { DeploymentRecoveryFacts, DeploymentWaitAudit } from './deployment-wait/recovery-facts.js';
import type {
  AttachEntrustedWorkArtifactInput,
  AttachEntrustedWorkArtifactResult,
} from './EntrustedWorkArtifactEvidence.js';
import type { OrdinaryTaskMutation, OrdinaryTaskMutationResult } from './OrdinaryTaskMutation.js';
import type {
  EntrustedTaskDataControllerTransition,
  EntrustedTaskDataControllerTransitionResult,
} from './TaskDataControllerTransition.js';
import type { TaskProbeSource } from './TaskProbeSource.js';

export const ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED = 'ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED' as const;
export const ENTRUSTED_WORK_ADMISSION_CONFLICT = 'ENTRUSTED_WORK_ADMISSION_CONFLICT' as const;

export type TaskRegistrationPosition = { timestamp: number; id: string };
export type TaskRegistrationPage = { tasks: TaskItem[]; nextCursor?: TaskRegistrationPosition };
export const TASK_SUBJECT_ALREADY_EXISTS = 'TASK_SUBJECT_ALREADY_EXISTS' as const;
export const TASK_SUBJECT_NAMESPACE_RESERVED = 'TASK_SUBJECT_NAMESPACE_RESERVED' as const;
export const TASK_SUBJECT_SNAPSHOT_CONFLICT = 'TASK_SUBJECT_SNAPSHOT_CONFLICT' as const;

/** The cutover excludes typed custody, tracking and namespaced producers such as F266. */
export function isOrdinaryImplementTask(task: {
  readonly kind?: TaskItem['kind'];
  readonly subjectKey?: string | null;
  readonly entrustedWork?: unknown;
}): boolean {
  return task.kind === 'work' && task.subjectKey === null && task.entrustedWork === undefined;
}

/** Internal read/authorize/write fence. Null asserts that the subject is still absent. */
export interface TaskSubjectUpsertCondition {
  readonly expected: TaskItem | null;
}

/** Host-owned liveness fence checked at the aggregate's actual write boundary. */
export interface TaskMutationWriteFence {
  /** Existing canonical keys read by this host fence; watched alongside the Task, never a second store. */
  readonly watchKeys?: readonly string[];
  assertCurrent(): void | Promise<void>;
}

export function createTaskSubjectSnapshotConflictError(subjectKey: string): Error & { code: string } {
  return Object.assign(new Error(`Task subject ${subjectKey} changed after authorization`), {
    code: TASK_SUBJECT_SNAPSHOT_CONFLICT,
  });
}

export function isTaskSubjectSnapshotConflictError(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === TASK_SUBJECT_SNAPSHOT_CONFLICT;
}

export type EntrustedWorkTerminalClosure = Exclude<EntrustedWorkV1['closure'], { state: 'open' }>;

export interface AdmitEntrustedWorkStoreInput {
  /** Public create policy, fenced by the aggregate authorized by the Host. Internal lifecycle admission may still resume. */
  readonly createOptions?: { readonly onConflict: 'error' | 'update'; readonly expected: TaskItem | null };
  readonly subjectKey: string;
  readonly task: Pick<CreateTaskInput, 'threadId' | 'title' | 'why' | 'createdBy' | 'ownerCatId' | 'userId'>;
  readonly entrustedWork: EntrustedWorkV1;
}

export interface AdmitEntrustedWorkStoreResult {
  readonly kind: 'admitted' | 'resumed';
  readonly task: TaskItem;
}

export interface CloseEntrustedWorkStoreInput {
  readonly expectedThreadId?: string;
  readonly expectedRevision: number;
  readonly closure: EntrustedWorkTerminalClosure;
  /** Internal Artifact-owner snapshot, never accepted from a closure tool payload. */
  readonly artifactSnapshot?: NonNullable<EntrustedWorkV1['completion']>['artifactSnapshot'];
}

export type CloseEntrustedWorkStoreResult =
  | { readonly kind: 'closed'; readonly task: TaskItem }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'not_entrusted'; readonly task: TaskItem }
  | { readonly kind: 'thread_conflict' | 'revision_conflict' | 'already_closed'; readonly task: TaskItem };

export interface UpdateEntrustedWorkStoreInput {
  readonly expectedThreadId?: string;
  readonly expectedRevision: number;
  readonly status?: Exclude<TaskItem['status'], 'done'>;
  readonly time?: {
    readonly [K in keyof EntrustedWorkV1['time']]?: EntrustedWorkV1['time'][K] | null;
  };
  readonly artifactRefs?: readonly string[];
  readonly progress?: EntrustedWorkV1['progress'] | null;
}

export type UpdateEntrustedWorkStoreResult =
  | { readonly kind: 'updated'; readonly task: TaskItem }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'not_entrusted'; readonly task: TaskItem }
  | {
      readonly kind: 'thread_conflict' | 'revision_conflict' | 'already_closed' | 'no_change';
      readonly task: TaskItem;
    };

export function createEntrustedWorkTerminalActionRequiredError(taskId: string): Error & { code: string } {
  return Object.assign(new Error(`Entrusted work task ${taskId} requires a typed closure action`), {
    code: ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED,
  });
}

export function createEntrustedWorkAdmissionConflictError(subjectKey: string): Error & { code: string } {
  return Object.assign(new Error(`Entrusted work admission conflicts with subject ${subjectKey}`), {
    code: ENTRUSTED_WORK_ADMISSION_CONFLICT,
  });
}

export function createTaskSubjectAlreadyExistsError(subjectKey: string): Error & { code: string } {
  return Object.assign(new Error(`Task subject ${subjectKey} already has a canonical owner`), {
    code: TASK_SUBJECT_ALREADY_EXISTS,
  });
}

export function isEntrustedWorkSubjectKey(subjectKey: string): boolean {
  return subjectKey.startsWith('entrusted:');
}

export function assertGenericTaskSubjectNamespaceAllowed(subjectKey: string): void {
  if (!isEntrustedWorkSubjectKey(subjectKey)) return;
  throw Object.assign(
    new Error(`Task subject namespace is reserved for typed entrusted-work admission: ${subjectKey}`),
    {
      code: TASK_SUBJECT_NAMESPACE_RESERVED,
    },
  );
}

export function assertEntrustedWorkReplayCompatible(
  subjectKey: string,
  existing: TaskItem,
  proposed: EntrustedWorkV1,
): void {
  const current = existing.entrustedWork;
  const replayShape = (work: EntrustedWorkV1) => ({
    basis: work.admission.basis,
    sourceRefs: work.admission.sourceRefs,
    idempotencyKey: work.admission.idempotencyKey,
    authorityRef: 'authorityRef' in work.admission ? work.admission.authorityRef : undefined,
    intendedOutcome: work.intendedOutcome,
    closure: {
      condition: work.closure.condition,
      expectedSignal: work.closure.expectedSignal,
    },
  });
  if (
    existing.kind !== 'work' ||
    existing.subjectKey !== subjectKey ||
    !current ||
    JSON.stringify(replayShape(current)) !== JSON.stringify(replayShape(proposed))
  ) {
    throw createEntrustedWorkAdmissionConflictError(subjectKey);
  }
}

export function isEntrustedWorkTerminalActionRequiredError(
  error: unknown,
): error is Error & { code: typeof ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED } {
  return (
    error instanceof Error && (error as Error & { code?: string }).code === ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED
  );
}

export function assertEntrustedWorkStatusUpdateAllowed(task: TaskItem, input: UpdateTaskInput): void {
  if (!task.entrustedWork) return;
  const changesCustodyOwner = input.ownerCatId !== undefined && input.ownerCatId !== task.ownerCatId;
  const changesCustodyThread = input.threadId !== undefined && input.threadId !== task.threadId;
  if (input.status === 'done' || changesCustodyOwner || changesCustodyThread) {
    throw createEntrustedWorkTerminalActionRequiredError(task.id);
  }
}

export function assertEntrustedWorkGenericUpdateAllowed(task: TaskItem): void {
  if (!task.entrustedWork) return;
  throw Object.assign(new Error(`Entrusted work task ${task.id} cannot be updated outside its typed lifecycle`), {
    code: ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED,
  });
}

export function assertEntrustedWorkGenericDeletionAllowed(task: TaskItem): void {
  if (isOrdinaryImplementTask(task) && task.executionRef) throw new Error('TASK_EXECUTION_MUST_STOP_BEFORE_DELETION');
  if (!task.entrustedWork) return;
  throw Object.assign(new Error(`Entrusted work task ${task.id} cannot be deleted outside its typed lifecycle`), {
    code: ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED,
  });
}

export function assertEntrustedWorkGenericUpsertAllowed(task: TaskItem): void {
  if (!task.entrustedWork) return;
  throw Object.assign(new Error(`Entrusted work task ${task.id} cannot be upserted outside its typed lifecycle`), {
    code: ENTRUSTED_WORK_TERMINAL_ACTION_REQUIRED,
  });
}

/** Common server-side contract for in-memory and Redis task stores. */
export class TaskPageCursorExpiredError extends Error {}

export interface ITaskStore {
  mutateOrdinaryTask(
    command: OrdinaryTaskMutation,
    writeFence?: TaskMutationWriteFence,
  ): OrdinaryTaskMutationResult | Promise<OrdinaryTaskMutationResult>;
  transitionEntrustedTaskDataController(
    input: EntrustedTaskDataControllerTransition,
    writeFence?: TaskMutationWriteFence,
  ): EntrustedTaskDataControllerTransitionResult | Promise<EntrustedTaskDataControllerTransitionResult>;
  replacePluginWait(taskId: string, input: ReplacePluginWaitInput): TaskItem | null | Promise<TaskItem | null>;
  hasDevelopmentSource(query: DevelopmentSourceQuery): boolean | Promise<boolean>;
  findDevelopmentWork(userId: string, scope: DevelopmentScopeV1): TaskItem[] | Promise<TaskItem[]>;
  transitionDevelopmentWork(input: DevelopmentWorkTransition): DevelopmentWorkResult | Promise<DevelopmentWorkResult>;
  /** Private registration and canonical Task read from one aggregate snapshot. */
  getWaitRegistration(
    taskId: string,
  ): TypedWaitRegistrationSnapshot | null | Promise<TypedWaitRegistrationSnapshot | null>;
  create(input: CreateTaskInput): TaskItem | Promise<TaskItem>;
  get(taskId: string): TaskItem | null | Promise<TaskItem | null>;
  update(taskId: string, input: UpdateTaskInput): TaskItem | null | Promise<TaskItem | null>;
  completeProbeIfCurrent(taskId: string, source: TaskProbeSource): TaskItem | null | Promise<TaskItem | null>;
  updateIfThreadId(
    taskId: string,
    expectedThreadId: string,
    input: UpdateTaskInput,
  ): TaskItem | null | Promise<TaskItem | null>;
  listByThread(threadId: string): TaskItem[] | Promise<TaskItem[]>;
  /** Bounded raw task-index page; cursor belongs to this thread and is revalidated on every read. */
  listByThreadPage?(
    threadId: string,
    limit: number,
    afterId?: string,
  ):
    | { tasks: TaskItem[]; scannedCount?: number; nextCursor?: string }
    | Promise<{ tasks: TaskItem[]; scannedCount?: number; nextCursor?: string }>;
  delete(taskId: string): boolean | Promise<boolean>;
  deleteByThread(threadId: string): number | Promise<number>;
  getBySubject(subjectKey: string): TaskItem | null | Promise<TaskItem | null>;
  /** A supplied condition must be checked atomically with the subject aggregate write. */
  upsertBySubject(input: CreateTaskInput, condition?: TaskSubjectUpsertCondition): TaskItem | Promise<TaskItem>;
  upsertBySubjectWithManagedWorkBinding(
    input: CreateTaskInput,
    binding: ManagedWorkBinding,
  ): TaskItem | Promise<TaskItem>;
  listByKind(kind: TaskKind): TaskItem[] | Promise<TaskItem[]>;
  listByRegistrationBefore?(
    kind: TaskKind,
    startedAt: number,
    limit: number,
    after?: TaskRegistrationPosition,
  ): TaskRegistrationPage | Promise<TaskRegistrationPage>;
  listDueDeploymentWaitRecovery(limit?: number, now?: number): TaskItem[] | Promise<TaskItem[]>;
  listDeploymentWaitProjectionCandidates(): TaskItem[] | Promise<TaskItem[]>;
  listDeploymentWaitAuditCandidates(
    limit?: number,
    now?: number,
  ): DeploymentWaitAudit[] | Promise<DeploymentWaitAudit[]>;
  ackDeploymentWaitAudit(entry: DeploymentWaitAudit): boolean | Promise<boolean>;
  failDeploymentWaitAudit(entry: DeploymentWaitAudit, now: number): void | Promise<void>;
  finishDeploymentWaitRecovery(task: TaskItem, now: number, failed: boolean): void | Promise<void>;
  getDeploymentWaitRecoveryFacts(id: string): DeploymentRecoveryFacts | null | Promise<DeploymentRecoveryFacts | null>;

  patchAutomationState(taskId: string, patch: Partial<AutomationState>): TaskItem | null | Promise<TaskItem | null>;
  bindManagedWorkBinding(
    taskId: string,
    binding: ManagedWorkBinding,
  ): ManagedWorkBinding | null | Promise<ManagedWorkBinding | null>;
  getManagedWorkBinding(taskId: string): ManagedWorkBinding | null | Promise<ManagedWorkBinding | null>;
  admitEntrustedWork(
    input: AdmitEntrustedWorkStoreInput,
  ): AdmitEntrustedWorkStoreResult | Promise<AdmitEntrustedWorkStoreResult>;
  closeEntrustedWork(
    taskId: string,
    input: CloseEntrustedWorkStoreInput,
    writeFence?: TaskMutationWriteFence,
  ): CloseEntrustedWorkStoreResult | Promise<CloseEntrustedWorkStoreResult>;
  updateEntrustedWork(
    taskId: string,
    input: UpdateEntrustedWorkStoreInput,
    writeFence?: TaskMutationWriteFence,
  ): UpdateEntrustedWorkStoreResult | Promise<UpdateEntrustedWorkStoreResult>;
  /** Internal verified-publication append; never the generic callback artifactRefs replacement. */
  attachEntrustedWorkArtifactEvidence(
    taskId: string,
    input: AttachEntrustedWorkArtifactInput,
  ): AttachEntrustedWorkArtifactResult | Promise<AttachEntrustedWorkArtifactResult>;
  /** Replace complete state only while the observed wait generation/task revision is still current. */
  replaceAutomationStateIfGeneration(
    taskId: string,
    input: ReplaceAutomationStateIfGenerationInput,
  ): TaskItem | null | Promise<TaskItem | null>;
  /** Replace a work Task's complete deployment wait state under the same generation/revision CAS. */
  replaceDeploymentWaitIfGeneration(
    taskId: string,
    input: ReplaceDeploymentWaitIfGenerationInput,
  ): TaskItem | null | Promise<TaskItem | null>;
}

export interface ReplaceAutomationStateIfGenerationInput {
  /** Registration metadata changes with the wait CAS, never through an earlier upsert. */
  readonly trackingRegistration?: Pick<TaskItem, 'threadId' | 'title' | 'ownerCatId' | 'userId' | 'why'> & {
    readonly managedWorkBinding?: ManagedWorkBinding;
  };
  /** Producer-owned proof installed atomically with a new await generation; never public Task state. */
  readonly waitRegistration?: TypedWaitRegistration;
  readonly expectedGeneration: number | null;
  readonly expectedUpdatedAt?: number;
  readonly automationState: AutomationState | undefined;
  readonly why?: string;
  readonly status?: TaskItem['status'];
}

export interface ReplaceDeploymentWaitIfGenerationInput {
  readonly expectedTaskAssignment?: import('./OrdinaryTaskMutation.js').OrdinaryTaskExpectation;
  /** Producer-owned proof installed atomically with a new await generation; never public Task state. */
  readonly waitRegistration?: TypedWaitRegistration;
  readonly expectedGeneration: number | null;
  /** Exact aggregate wait snapshot; generation and millisecond timestamp alone cannot fence termination. */
  readonly expectedDeploymentWait: DeploymentWaitStateV1 | undefined;
  readonly expectedUpdatedAt?: number;
  readonly deploymentWait: DeploymentWaitStateV1 | undefined;
  readonly status?: Exclude<TaskItem['status'], 'done'>;
}

export interface ReplacePluginWaitInput {
  readonly expectedStatus: TaskItem['status'];
  /** Derived by Host from the current native invocation, never accepted as plugin input. */
  readonly newRegistration?: boolean;
  readonly expectedState: PluginWaitState | undefined;
  readonly expectedGeneration: number | null;
  readonly state: PluginWaitState;
}
