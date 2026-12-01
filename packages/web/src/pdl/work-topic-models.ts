import type { WorkTopicDetailResponse, WorkTopicStatus, WorkTopicSummary } from '@cat-cafe/shared';

/** Stable deep link; survives rename/archive because it only carries the id. */
export const WORK_TOPIC_HASH_PREFIX = '#topic/';

export function workTopicDeepLink(topicId: string): string {
  return `${WORK_TOPIC_HASH_PREFIX}${encodeURIComponent(topicId)}`;
}

/** Theme-independent overview page for a topic (the hash link stays canonical). */
export function workTopicPageLink(topicId: string): string {
  return `/topics/${encodeURIComponent(topicId)}`;
}

/** Accept the canonical hash and the `/topics/<id>` path form. */
export function readWorkTopicRoute(hash: string, pathname = ''): string | null {
  const fromHash = hash.startsWith(WORK_TOPIC_HASH_PREFIX)
    ? decodeURIComponent(hash.slice(WORK_TOPIC_HASH_PREFIX.length))
    : '';
  if (fromHash) return fromHash;
  const match = /^\/topics\/([^/]+)\/?$/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

const AVAILABILITY_LABELS: Readonly<Record<string, string>> = {
  ready: '可用',
  missing: '目录不存在',
  denied_root: '不在授权根内',
  runtime_read_only: '当前只读',
  not_directory: '不是目录',
  invalid_sub_path: '绑定的子目录无效',
  io_error: '读取失败',
};

export function availabilityLabel(reason: string): string {
  return AVAILABILITY_LABELS[reason] ?? reason;
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  TOPIC_ARCHIVED: '主题已归档，请先恢复再操作',
  TOPIC_NOT_FOUND: '主题不存在或无权访问',
  DIRECTORY_NOT_FOUND: '目录已解绑，请选择其他目录',
  TRANSFER_CONFIRMATION_REQUIRED: '该会话已属于另一个主题，确认后才能转移',
  FILE_EXISTS: '主题目录中已有同名文件',
  DELIVERY_REGISTRATION_PENDING: '文件已落盘，台账登记待重试',
  SOURCE_LOOKUP_INCOMPLETE: '来源查询未完成，请稍后重试（未写入台账）',
  IDEMPOTENCY_CONFLICT: '同一请求已用不同参数提交',
  MEMBERSHIP_LIMIT: '主题成员已达上限',
  INVALID_PATH: '路径不合法',
  CURSOR_SCOPE_CHANGED: '主题成员已变化，列表已刷新',
};

export function workTopicErrorMessage(code: string | undefined, fallback: string): string {
  return (code && ERROR_MESSAGES[code]) || fallback;
}

export interface WorkTopicRow {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly status: WorkTopicStatus;
  readonly archived: boolean;
  readonly memberCount: number;
  readonly directoryCount: number;
  readonly href: string;
}

export function buildWorkTopicListModel(topics: readonly WorkTopicSummary[]): WorkTopicRow[] {
  return topics.map(({ topic, threadCount, directoryCount }) => ({
    id: topic.id,
    title: topic.title,
    objective: topic.objective ?? '',
    status: topic.status,
    archived: topic.status === 'archived',
    memberCount: threadCount,
    directoryCount,
    href: workTopicDeepLink(topic.id),
  }));
}

export interface WorkTopicDirectoryRow {
  readonly bindingId: string;
  readonly label: string;
  readonly canonicalPath: string;
  readonly subPath: string;
  readonly isDefault: boolean;
  readonly canStartThread: boolean;
  readonly canBrowseFiles: boolean;
  readonly availability: string;
  readonly availabilityLabel: string;
}

export interface WorkTopicDetailModel {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly status: WorkTopicStatus;
  readonly archived: boolean;
  readonly directories: WorkTopicDirectoryRow[];
  readonly threadIds: readonly string[];
  readonly privateDirectory: { readonly available: boolean; readonly reason: string };
}

export function buildWorkTopicDetailModel(detail: WorkTopicDetailResponse): WorkTopicDetailModel {
  return {
    id: detail.topic.id,
    title: detail.topic.title,
    objective: detail.topic.objective ?? '',
    status: detail.topic.status,
    archived: detail.topic.status === 'archived',
    directories: detail.directories.map((probe) => ({
      bindingId: probe.binding.bindingId,
      label: probe.binding.label,
      canonicalPath: probe.binding.canonicalPath,
      subPath: probe.binding.subPath ?? '',
      isDefault: probe.isDefaultForNewThreads,
      canStartThread: probe.canStartThread,
      canBrowseFiles: probe.canBrowseFiles,
      availability: probe.startThreadReason ?? 'ready',
      availabilityLabel: availabilityLabel(probe.startThreadReason ?? 'ready'),
    })),
    threadIds: detail.threadIds,
    privateDirectory: {
      available: detail.topicDirectory.available,
      reason: detail.topicDirectory.path ?? detail.topicDirectory.reason ?? '',
    },
  };
}

/** Owner-scoped REST calls the PDL contract issues (kept pure for tests). */
export function workTopicListRequest(): string {
  return '/api/work-topics?status=all';
}

export function workTopicDetailRequest(topicId: string): string {
  return `/api/work-topics/${encodeURIComponent(topicId)}`;
}

export function workTopicWorksPageRequest(topicId: string, cursor?: string): string {
  const base = `/api/artifacts?view=works&read=pages&workTopicId=${encodeURIComponent(topicId)}`;
  return cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base;
}
/** One entry per unified action the PDL binding layer exposes. */
export const WORK_TOPIC_ACTIONS = [
  'wtRead',
  'wtCreate',
  'wtUpdate',
  'wtArchive',
  'wtRestore',
  'wtBindDir',
  'wtReconnectDir',
  'wtUnbindDir',
  'wtSetDefaultDir',
  'wtCreateThread',
  'wtAttachThread',
  'wtDetachThread',
  'wtCreateFromGroup',
  'wtSaveDelivery',
] as const;

export type WorkTopicActionName = (typeof WORK_TOPIC_ACTIONS)[number];

export interface WorkTopicActionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
  /** Pass these arguments back to the same action when the user chooses Retry. */
  readonly retry?: Readonly<Record<string, unknown>>;
}

export function workTopicErrorResult(error: unknown): WorkTopicActionResult {
  const code =
    error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
  const details =
    error && typeof error === 'object' && 'details' in error
      ? ((error as { details?: Record<string, unknown> }).details ?? undefined)
      : undefined;
  const fallback = error instanceof Error ? error.message : String(error);
  const directoryUnavailable = code === 'DIRECTORY_UNAVAILABLE' || code === 'DEFAULT_DIRECTORY_UNAVAILABLE';
  const reason = details?.reason;
  return {
    ok: false,
    ...(code ? { code } : {}),
    message: directoryUnavailable
      ? `${typeof reason === 'string' ? availabilityLabel(reason) : '目录不可用'}，请重连或选择其他目录`
      : workTopicErrorMessage(code, fallback),
    ...(details ? { details } : {}),
  };
}
