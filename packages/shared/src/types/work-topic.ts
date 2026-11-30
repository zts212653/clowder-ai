/**
 * WorkTopic（工作主题）v1 shared contract.
 *
 * A WorkTopic is a business object above `Thread.projectPath`: it groups
 * directories, conversations and deliveries around one piece of work.
 * It is NOT a Console theme (see `dsh-system`), and it never changes the
 * single-absolute-`workingDirectory` execution model of a conversation.
 */

export type WorkTopicStatus = 'active' | 'archived';

/** Ledger field limits shared by API validation and the agent context renderer. */
export const WORK_TOPIC_TITLE_MAX = 120;
export const WORK_TOPIC_OBJECTIVE_MAX = 500;
export const WORK_TOPIC_DIRECTORY_LABEL_MAX = 60;
export const WORK_TOPIC_DELIVERY_TITLE_MAX = 200;
/** Agent context lists at most this many bound directories (token budget guard). */
export const WORK_TOPIC_AGENT_CONTEXT_MAX_DIRECTORIES = 12;
export const WORK_TOPIC_MAX_DIRECTORIES = 32;
export const WORK_TOPIC_MAX_MEMBERS = 500;

/** Topic-private directory: `<CAT_CAFE_WORKSPACE_ROOT>/topics/<topicId>/`. */
export interface WorkTopicDirectorySpec {
  readonly rootKind: 'persistent-workspace';
  /** Always `topics/<topicId>`; a rename never changes it. */
  readonly relativePath: string;
  /** Real absolute path resolved at lazy creation time. */
  readonly canonicalPath: string;
}

export interface WorkTopic {
  /** `wtopic_<uuid>` */
  readonly id: string;
  readonly ownerUserId: string;
  readonly title: string;
  readonly objective?: string;
  readonly status: WorkTopicStatus;
  readonly topicDir?: WorkTopicDirectorySpec;
  /** Binding used by conversations created without an explicit directory. */
  readonly defaultBindingId?: string | null;
  /** Monotonic per member add/remove/transfer; guards work-page cursors. */
  readonly membershipVersion: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt?: number | null;
}

export interface WorkTopicDirectoryBinding {
  /** `wtbind_<uuid>`; preserved across reconnect to a new path. */
  readonly bindingId: string;
  readonly topicId: string;
  readonly label: string;
  /** realpath-normalised absolute path; deduplicated inside one topic. */
  readonly canonicalPath: string;
  /** Optional relative sub-directory; `..` escapes are rejected. */
  readonly subPath?: string;
  /** Existing F063 shared root id for display/deep-link only. Never created here. */
  readonly workspaceRootId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type WorkTopicDirectoryAvailability =
  | 'ready'
  | 'missing'
  | 'denied_root'
  | 'runtime_read_only'
  | 'not_directory'
  | 'invalid_sub_path'
  | 'io_error';

/** Dual-state probe: execution admission and file browsing are different gates. */
export interface WorkTopicDirectoryProbe {
  readonly binding: WorkTopicDirectoryBinding;
  readonly isDefaultForNewThreads: boolean;
  readonly canStartThread: boolean;
  readonly startThreadReason?: Exclude<WorkTopicDirectoryAvailability, 'ready'>;
  readonly canBrowseFiles: boolean;
  readonly browseWorktreeId?: string;
}

export type WorkTopicDeliveryTarget =
  | {
      readonly kind: 'topic-file';
      /** Relative to the topic directory, e.g. `files/report.html`. */
      readonly relativePath: string;
      readonly sha256: string;
      readonly size: number;
    }
  | {
      readonly kind: 'workspace-file';
      readonly worktreeId: string;
      readonly path: string;
      readonly revision: string;
    };

export interface WorkTopicDelivery {
  /** `wtdel_<uuid>` */
  readonly deliveryId: string;
  readonly topicId: string;
  readonly ownerUserId: string;
  readonly idempotencyKey?: string;
  readonly savedBy: { readonly kind: 'human' | 'cat'; readonly actorId: string };
  readonly target: WorkTopicDeliveryTarget;
  readonly title: string;
  readonly mime: string;
  readonly sourceThreadId?: string;
  readonly sourceMessageId?: string;
  /** Merges with the auto-collected conversation work card when it matches. */
  readonly sourceWorkContentRef?: string;
  /** Fixed version of the source work at save time, so the card states what was saved. */
  readonly sourceWorkOwnerRevision?: number;
  readonly createdAt: number;
}

/** Read-only snapshot injected into an agent prompt (never a write handle). */
export interface WorkTopicAgentContext {
  readonly topicId: string;
  readonly title: string;
  readonly objective?: string;
  /**
   * The working directory frozen for this invocation, or `null` when the Host
   * could not freeze an absolute path (legacy `default`/virtual projectPath).
   * A sentinel is never rendered as if it were a real directory.
   */
  readonly currentThreadWorkingDirectory: string | null;
  readonly boundDirectories: ReadonlyArray<{
    readonly label: string;
    readonly path: string;
    readonly isCurrentCwd: boolean;
  }>;
}

/** List row: topic plus cheap summary counts. */
export interface WorkTopicSummary {
  readonly topic: WorkTopic;
  readonly threadCount: number;
  readonly directoryCount: number;
}

export interface WorkTopicsResponse {
  readonly topics: WorkTopicSummary[];
}

/** Pending-write receipt returned with `503 DELIVERY_REGISTRATION_PENDING`. */
export interface WorkTopicWrittenTarget {
  readonly relativePath: string;
  readonly sha256: string;
  readonly size: number;
}

export interface WorkTopicDetailResponse {
  readonly topic: WorkTopic;
  readonly directories: WorkTopicDirectoryProbe[];
  readonly threadIds: string[];
  readonly topicDirectory: {
    readonly available: boolean;
    readonly path?: string;
    readonly reason?: WorkTopicDirectoryAvailability | 'workspace_unavailable';
  };
}

export interface WorkTopicDeliveryResponse {
  readonly delivery: WorkTopicDelivery;
  /** True when the request replayed an already-registered delivery. */
  readonly replayed: boolean;
}

export interface WorkTopicFileEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly kind: 'file' | 'directory';
  readonly size: number;
  readonly modifiedAt: number;
}

export interface WorkTopicFilesResponse {
  readonly entries: WorkTopicFileEntry[];
}

/** Stable machine-readable failure codes shared by API, web and themes. */
export const WORK_TOPIC_ERROR_CODES = {
  TOPIC_NOT_FOUND: 'TOPIC_NOT_FOUND',
  TOPIC_ARCHIVED: 'TOPIC_ARCHIVED',
  DIRECTORY_NOT_FOUND: 'DIRECTORY_NOT_FOUND',
  DIRECTORY_DUPLICATE: 'DIRECTORY_DUPLICATE',
  DIRECTORY_UNAVAILABLE: 'DIRECTORY_UNAVAILABLE',
  DEFAULT_DIRECTORY_UNAVAILABLE: 'DEFAULT_DIRECTORY_UNAVAILABLE',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  FILE_EXISTS: 'FILE_EXISTS',
  DELIVERY_REGISTRATION_PENDING: 'DELIVERY_REGISTRATION_PENDING',
  WORKSPACE_UNAVAILABLE: 'WORKSPACE_UNAVAILABLE',
  INVALID_PATH: 'INVALID_PATH',
  THREAD_NOT_FOUND: 'THREAD_NOT_FOUND',
  THREAD_ALREADY_IN_TOPIC: 'THREAD_ALREADY_IN_TOPIC',
  TRANSFER_CONFIRMATION_REQUIRED: 'TRANSFER_CONFIRMATION_REQUIRED',
  MEMBERSHIP_LIMIT: 'MEMBERSHIP_LIMIT',
  ATTENTION_GROUP_NOT_FOUND: 'ATTENTION_GROUP_NOT_FOUND',
  CURSOR_SCOPE_CHANGED: 'CURSOR_SCOPE_CHANGED',
  SOURCE_LOOKUP_INCOMPLETE: 'SOURCE_LOOKUP_INCOMPLETE',
} as const;

export type WorkTopicErrorCode = (typeof WORK_TOPIC_ERROR_CODES)[keyof typeof WORK_TOPIC_ERROR_CODES];

export interface WorkTopicErrorBody {
  readonly error: string;
  readonly code: WorkTopicErrorCode;
  /** Optional machine-readable payload, e.g. a suggested non-conflicting name. */
  readonly details?: Record<string, unknown>;
}

/** Which existing conversation moved, surfaced by a transfer confirmation prompt. */
export interface WorkTopicThreadTransferImpact {
  readonly threadId: string;
  readonly fromTopicId: string;
  readonly fromTopicTitle: string;
  readonly toTopicId: string;
}

/** Manual attention group -> work topic upgrade (spec §9 `from-attention-group`). */
export interface WorkTopicFromGroupSkipped {
  readonly threadId: string;
  readonly reason: 'already_in_topic' | 'unavailable';
  readonly currentTopicId?: string;
}

export interface WorkTopicFromGroupPreview {
  readonly groupId: string;
  readonly threads: ReadonlyArray<{ readonly threadId: string; readonly title: string }>;
  readonly skipped: readonly WorkTopicFromGroupSkipped[];
}

export interface WorkTopicFromGroupResult {
  /** `null` only for a dry run. */
  readonly topic: WorkTopic | null;
  readonly preview: WorkTopicFromGroupPreview;
  readonly attachedThreadIds: readonly string[];
}
