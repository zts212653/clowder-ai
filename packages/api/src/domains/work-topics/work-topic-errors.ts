import { WORK_TOPIC_ERROR_CODES, type WorkTopicErrorCode } from '@cat-cafe/shared';

const STATUS_BY_CODE: Readonly<Record<WorkTopicErrorCode, number>> = {
  TOPIC_NOT_FOUND: 404,
  TOPIC_ARCHIVED: 409,
  DIRECTORY_NOT_FOUND: 404,
  DIRECTORY_DUPLICATE: 409,
  DIRECTORY_UNAVAILABLE: 409,
  DEFAULT_DIRECTORY_UNAVAILABLE: 409,
  IDEMPOTENCY_CONFLICT: 409,
  FILE_EXISTS: 409,
  DELIVERY_REGISTRATION_PENDING: 503,
  WORKSPACE_UNAVAILABLE: 503,
  INVALID_PATH: 400,
  THREAD_NOT_FOUND: 404,
  THREAD_ALREADY_IN_TOPIC: 409,
  TRANSFER_CONFIRMATION_REQUIRED: 409,
  MEMBERSHIP_LIMIT: 409,
  ATTENTION_GROUP_NOT_FOUND: 404,
  CURSOR_SCOPE_CHANGED: 409,
  SOURCE_LOOKUP_INCOMPLETE: 503,
};

/**
 * Typed WorkTopic failure. The route layer maps `statusCode` + `code` directly,
 * so the API never invents an ad-hoc status per call site.
 */
export class WorkTopicError extends Error {
  readonly code: WorkTopicErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(code: WorkTopicErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'WorkTopicError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
    if (details) this.details = details;
  }
}

export function isWorkTopicError(value: unknown): value is WorkTopicError {
  return value instanceof WorkTopicError;
}

/** Non-owner reads/writes answer `404` so topic existence is not probeable. */
export function topicNotFound(): WorkTopicError {
  return new WorkTopicError(WORK_TOPIC_ERROR_CODES.TOPIC_NOT_FOUND, 'Work topic not found');
}
