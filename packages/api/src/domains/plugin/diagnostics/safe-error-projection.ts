/**
 * F202 W2-6b — a bounded view of an error that is safe to write to the Host log.
 *
 * What a plugin, or an SDK it uses, throws can carry anything, and no pattern proves a piece of free
 * text holds no credential: a password needs no "=", a token needs no digit, and V8 copies the whole
 * message into the stack. So no free text is kept — not the message, not the text of a stack line.
 * Kept is only what the Host can vouch for, or what has a shape a credential does not take:
 * - where the error comes from: a Host error with its closed-set code, or unverified;
 * - a conventional error class name, a Node system or `ERR_` code, an integer code, an HTTP status;
 * - code locations (file:line:column) read from a stack whose header is exactly the error's own, so
 *   no line of the message can pass for a frame; only a bounded prefix of the stack is scanned.
 * - structured OS detail (`syscall`, `path`, `errno`) only for an error that already carries a
 *   recognized system code, so a bare `EPERM`/`ERR_ACCESS_DENIED` can name the operation it lost.
 * - the two fixed messages Node's own permission model emits verbatim; a denial otherwise
 *   reaches the log as a code with no hint of which grant is missing.
 * Causes and aggregated errors get the same treatment, within fixed bounds. A property that throws
 * when read counts as absent.
 */
export type SafeErrorOrigin = 'host' | 'unverified';

export interface SafeErrorProjection {
  readonly origin: SafeErrorOrigin;
  readonly type?: string;
  readonly code?: string | number;
  readonly status?: number;
  /**
   * Only a Node permission-model message, matched verbatim against the fixed text Node emits.
   * It names the denied API and the missing grant, which a bare `ERR_ACCESS_DENIED` loses.
   */
  readonly message?: string;
  /** Closed-set Node filesystem grant associated with a permission denial. */
  readonly permission?: 'FileSystemRead' | 'FileSystemWrite';
  /** System-call name, bounded and shape-checked. */
  readonly syscall?: string;
  /** Offending path, bounded. Only kept together with a recognized system code. */
  readonly path?: string;
  /** Numeric errno, only together with a recognized system code. */
  readonly errno?: number;
  readonly at?: readonly string[];
  readonly cause?: SafeErrorProjection;
  readonly errors?: readonly SafeErrorProjection[];
}

/** How the caller, which knows the Host's own errors, recognizes one. */
export interface HostErrorRecognition {
  /** The closed-set code, when this very object is a Host error. */
  readonly hostCode: (error: object) => string | undefined;
}

const MAX_DEPTH = 4;
const MAX_ERRORS = 16;
const MAX_AGGREGATED = 5;
const MAX_FRAMES = 8;
const MAX_STACK_SCAN = 16_384;
const MAX_STACK_LINES = 64;

const CONVENTIONAL_TYPE = /^(?:[A-Z][A-Za-z0-9]{0,40})?(?:Error|Exception)$/u;
const SYSTEM_CODE = /^(?:E[A-Z_]{2,24}|ERR_[A-Z_]{2,60})$/u;
const FRAME_PREFIX = '    at ';
// POSIX, file URL, node: internal, and Windows drive-letter frames (backslashes allowed).
const LOCATION = /^(?:.*? \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/|node:)[^()]*?):(\d+):(\d+)\)?$/u;
const UNREADABLE = Symbol('unreadable');

/**
 * The two message shapes the Node permission model itself emits. Matching the whole message
 * (not a prefix) keeps arbitrary plugin text out while making the denial self-explanatory.
 */
const PERMISSION_MODEL_MESSAGE =
  /^(?:Access to this API has been restricted\.(?: Use --allow-fs-write to manage permissions\.)?|fs\.[A-Za-z]+ API requires full fs\.read and fs\.write permissions\.)$/u;
const MAX_MESSAGE = 200;
const MAX_PATH = 512;
const SYSCALL = /^[a-z][a-z0-9_]{0,31}$/u;

const NO_RECOGNITION: HostErrorRecognition = { hostCode: () => undefined };

function read(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return UNREADABLE;
  }
}

function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** What V8 writes as the first part of the stack: `Error.prototype.toString` of the error. */
function stackHeaders(error: object): readonly string[] {
  const name = read(error, 'name');
  const message = read(error, 'message');
  const shownName = name === undefined ? 'Error' : name;
  const shownMessage = message === undefined ? '' : message;
  if (typeof shownName !== 'string' || typeof shownMessage !== 'string') return [];
  const plain = shownMessage === '' ? shownName : shownName === '' ? shownMessage : `${shownName}: ${shownMessage}`;
  // Node's internal errors render as `Error [ERR_X]: message`, while `name` stays `Error`.
  const code = read(error, 'code');
  if (typeof code !== 'string' || !SYSTEM_CODE.test(code)) return [plain];
  const bracketed = `${shownName} [${code}]`;
  return [plain, shownMessage === '' ? bracketed : `${bracketed}: ${shownMessage}`];
}

/** The code locations of the stack's frames, when the stack verifiably starts with the error's own header. */
function locations(error: object): readonly string[] | undefined {
  const stack = read(error, 'stack');
  if (typeof stack !== 'string') return undefined;
  const scanned = stack.slice(0, MAX_STACK_SCAN);
  const header = stackHeaders(error).find((candidate) => scanned.startsWith(candidate));
  if (header === undefined) return undefined;
  const lines = scanned.slice(header.length).split('\n', MAX_STACK_LINES);
  if (lines[0] !== '') return undefined;
  // A line the scan bound cut through is not a whole frame.
  const complete = scanned.length < stack.length ? lines.slice(1, -1) : lines.slice(1);
  const found: string[] = [];
  for (const line of complete) {
    if (!line.startsWith(FRAME_PREFIX)) break;
    const match = LOCATION.exec(line.slice(FRAME_PREFIX.length));
    if (match) found.push(`${match[1].split(/[?#]/u, 1)[0]}:${match[2]}:${match[3]}`);
    if (found.length === MAX_FRAMES) break;
  }
  return found.length > 0 ? found : undefined;
}

function conventionalType(error: object): string | undefined {
  const name = read(error, 'name');
  return typeof name === 'string' && CONVENTIONAL_TYPE.test(name) ? name : undefined;
}

function conventionalCode(error: object): string | number | undefined {
  const code = read(error, 'code');
  if (typeof code === 'number') return Number.isSafeInteger(code) ? code : undefined;
  return typeof code === 'string' && SYSTEM_CODE.test(code) ? code : undefined;
}

/** A permission-model denial whose message is exactly the fixed text Node generated. */
function permissionMessage(error: object, code: string | number | undefined): string | undefined {
  if (code !== 'ERR_ACCESS_DENIED') return undefined;
  const message = read(error, 'message');
  if (typeof message !== 'string' || message.length > MAX_MESSAGE) return undefined;
  return PERMISSION_MODEL_MESSAGE.test(message) ? message : undefined;
}

/**
 * Structured OS failure detail. Kept only for errors that already carry a recognized system
 * code, so a plugin-authored object cannot smuggle free text through these fields.
 */
function systemDetail(
  error: object,
  code: string | number | undefined,
): {
  permission?: SafeErrorProjection['permission'];
  syscall?: string;
  path?: string;
  errno?: number;
} {
  if (typeof code !== 'string') return {};
  const syscall = read(error, 'syscall');
  const path = read(error, 'path');
  const errno = read(error, 'errno');
  const nodePermission = code === 'ERR_ACCESS_DENIED' ? read(error, 'permission') : undefined;
  const permission =
    nodePermission === 'FileSystemRead' || nodePermission === 'FileSystemWrite' ? nodePermission : undefined;
  const resource = permission && permissionMessage(error, code) ? read(error, 'resource') : undefined;
  const resourcePath =
    typeof resource === 'string' && /^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(resource) && !/[\r\n\0]/u.test(resource)
      ? resource
      : undefined;
  const location = typeof path === 'string' && path.length > 0 ? path : resourcePath;
  return {
    permission,
    syscall: typeof syscall === 'string' && SYSCALL.test(syscall) ? syscall : undefined,
    path: location?.slice(0, MAX_PATH),
    errno: typeof errno === 'number' && Number.isSafeInteger(errno) ? errno : undefined,
  };
}

function httpStatus(error: object): number | undefined {
  const response = read(error, 'response');
  const nested = typeof response === 'object' && response !== null ? read(response, 'status') : undefined;
  for (const candidate of [read(error, 'status'), read(error, 'statusCode'), nested]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
  }
  return undefined;
}

function causeOf(error: object): unknown {
  if (!attempt(() => 'cause' in error)) return undefined;
  const cause = read(error, 'cause');
  return cause === UNREADABLE ? undefined : cause;
}

/** What an `AggregateError` collected (a failed start that also failed to roll back reports both). */
function aggregated(error: object): readonly unknown[] {
  return (
    attempt(() => {
      if (!(error instanceof AggregateError)) return [];
      const errors: unknown = error.errors;
      return Array.isArray(errors) ? errors.slice(0, MAX_AGGREGATED) : [];
    }) ?? []
  );
}

interface Walk {
  remaining: number;
  readonly inspected: Set<object>;
  readonly recognition: HostErrorRecognition;
}

function recognize(error: object, recognition: HostErrorRecognition) {
  const hostCode = attempt(() => recognition.hostCode(error));
  const origin: SafeErrorOrigin = hostCode !== undefined ? 'host' : 'unverified';
  return { origin, hostCode };
}

function nested(error: object, depth: number, walk: Walk) {
  if (depth >= MAX_DEPTH) return {};
  const rawCause = causeOf(error);
  const cause = rawCause === undefined ? undefined : project(rawCause, depth + 1, walk);
  const errors = aggregated(error)
    .map((entry) => project(entry, depth + 1, walk))
    .filter((entry): entry is SafeErrorProjection => entry !== undefined);
  return { cause, errors: errors.length === 0 ? undefined : errors };
}

/** The projection without its absent fields, so the log line shows only what is known. */
function present(projection: SafeErrorProjection): SafeErrorProjection {
  return Object.fromEntries(
    Object.entries(projection).filter(([, value]) => value !== undefined),
  ) as unknown as SafeErrorProjection;
}

function project(value: unknown, depth: number, walk: Walk): SafeErrorProjection | undefined {
  if (walk.remaining <= 0) return undefined;
  walk.remaining -= 1;
  if (typeof value !== 'object' || value === null) {
    return { origin: 'unverified', type: value === null ? 'null' : typeof value };
  }
  if (walk.inspected.has(value)) return undefined;
  walk.inspected.add(value);
  const { origin, hostCode } = recognize(value, walk.recognition);
  const code = hostCode ?? conventionalCode(value);
  return present({
    origin,
    type: conventionalType(value),
    code,
    status: origin === 'unverified' ? httpStatus(value) : undefined,
    message: permissionMessage(value, code),
    ...systemDetail(value, code),
    at: locations(value),
    ...nested(value, depth, walk),
  });
}

export function safeErrorProjection(
  error: unknown,
  recognition: HostErrorRecognition = NO_RECOGNITION,
): SafeErrorProjection {
  return project(error, 0, { remaining: MAX_ERRORS, inspected: new Set(), recognition }) ?? { origin: 'unverified' };
}
