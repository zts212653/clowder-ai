/**
 * Tiered startup bulkhead for the API entrypoint.
 *
 * Tier 0 is the kernel: HTTP listening, health/boot routes and session auth.
 * Only a Tier 0 failure may terminate the process. Tier 1 (core recovery and
 * diagnostics) and Tier 2 (optional subsystems such as plugin host, accounts
 * and schedulers) are isolated: a failure is recorded as `degraded` and the
 * API keeps serving. Safe mode skips non-kernel startup work entirely.
 */

export type BootMode = 'normal' | 'safe';
export type SubsystemTier = 0 | 1 | 2;
export type SubsystemStatus = 'ok' | 'degraded' | 'skipped';

export interface SubsystemState {
  id: string;
  tier: SubsystemTier;
  status: SubsystemStatus;
  errorCode?: string;
  message?: string;
  recoveryHint?: string;
  affectedPath?: string;
  updatedAt: number;
}

export interface BootStatusSnapshot {
  mode: BootMode;
  generatedAt: number;
  degradedCount: number;
  subsystems: SubsystemState[];
}

export interface SubsystemDescriptor {
  id: string;
  tier: SubsystemTier;
  recoveryHint?: string;
  affectedPath?: string;
}

export interface SubsystemFailure {
  errorCode?: string;
  message?: string;
  recoveryHint?: string;
  affectedPath?: string;
}

export interface SubsystemSkip {
  errorCode?: string;
  message?: string;
  recoveryHint?: string;
  affectedPath?: string;
}

export interface IsolatedOptions {
  /** Safe mode skips this subsystem and records `skipped` instead of running it. */
  skipInSafeMode?: boolean;
  skipMessage?: string;
  skipRecoveryHint?: string;
  skipErrorCode?: string;
  /** Translate an unexpected failure into a curated, safe description. */
  describeFailure?: (error: unknown) => SubsystemFailure;
  /** Override the default bounded log sink (structured warn). */
  onDegraded?: (state: SubsystemState) => void;
}

export type IsolatedOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'degraded'; error: unknown; state: SubsystemState }
  | { status: 'skipped'; state: SubsystemState };

export const SAFE_MODE_ENV = 'CAT_CAFE_SAFE_MODE';
export const DEFAULT_ERROR_CODE = 'SUBSYSTEM_FAILED';
const MAX_MESSAGE_LENGTH = 240;
const MAX_PATH_LENGTH = 512;
const REDACTED = '[已脱敏]';

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED],
  [/\b(?:sk|rk|pk|ghp|gho|ghu|ghs|github_pat|xox[abprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, REDACTED],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie|credential)s?\s*[=:]\s*)(["']?)([^\s,;，。'")\]}/\\]+)\2/gi,
    `$1$2${REDACTED}$2`,
  ],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, `$1${REDACTED}@`],
];

/** Long opaque blobs are redacted from free-form messages, never from paths. */
const LONG_BLOB_PATTERN = /\b[A-Za-z0-9_+/=-]{40,}\b/g;

/** `CAT_CAFE_SAFE_MODE=1` selects safe mode; any other value stays normal. */
export function resolveBootMode(env: NodeJS.ProcessEnv = process.env): BootMode {
  return env[SAFE_MODE_ENV]?.trim() === '1' ? 'safe' : 'normal';
}

export function normalizeBootErrorCode(value: unknown, fallback = DEFAULT_ERROR_CODE): string {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const normalized = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return normalized || fallback;
}

export function bootErrorCodeFrom(error: unknown, fallback = DEFAULT_ERROR_CODE): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') {
      const normalized = normalizeBootErrorCode(code, '');
      if (normalized) return normalized;
    }
  }
  return fallback;
}

function stripControlCharacters(text: string): string {
  let result = '';
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) result += character;
  }
  return result;
}

function redactPatterns(text: string, includeLongBlobs: boolean): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
  if (includeLongBlobs) result = result.replace(LONG_BLOB_PATTERN, REDACTED);
  return result;
}

/**
 * Bounded, single-line, secret-redacted message safe to expose on the boot
 * status route. Raw credentials, tokens and opaque blobs never survive.
 */
export function sanitizeBootMessage(value: unknown, maxLength = MAX_MESSAGE_LENGTH): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text = stripControlCharacters(String(value)).replace(/\s+/g, ' ').trim();
  text = redactPatterns(text, true);
  if (!text) return undefined;
  if (text.length > maxLength) text = `${text.slice(0, Math.max(1, maxLength - 1))}…`;
  return text;
}

/**
 * Paths are kept readable (users need to locate a damaged inventory file) while
 * credentials embedded in URLs or `token=...` fragments are still redacted.
 */
export function sanitizeBootPath(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  let text = redactPatterns(stripControlCharacters(raw), false).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (text.length > MAX_PATH_LENGTH) text = `${text.slice(0, Math.max(1, MAX_PATH_LENGTH - 1))}…`;
  return text;
}

function optionalFields(
  details: SubsystemFailure | SubsystemSkip,
): Pick<SubsystemState, 'errorCode' | 'message' | 'recoveryHint' | 'affectedPath'> {
  const message = sanitizeBootMessage(details.message);
  const recoveryHint = sanitizeBootMessage(details.recoveryHint, 360);
  const affectedPath = sanitizeBootPath(details.affectedPath);
  return {
    ...(details.errorCode ? { errorCode: normalizeBootErrorCode(details.errorCode) } : {}),
    ...(message ? { message } : {}),
    ...(recoveryHint ? { recoveryHint } : {}),
    ...(affectedPath ? { affectedPath } : {}),
  };
}

export interface SubsystemSupervisorOptions {
  /** Defaults to `CAT_CAFE_SAFE_MODE=1` in the supplied environment. */
  mode?: BootMode;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Structured warn sink; the API passes its Fastify logger adapter. */
  onDegraded?: (state: SubsystemState) => void;
}

export class SubsystemSupervisor {
  readonly mode: BootMode;
  private readonly now: () => number;
  private readonly onDegraded?: (state: SubsystemState) => void;
  private readonly states = new Map<string, SubsystemState>();

  constructor(options: SubsystemSupervisorOptions = {}) {
    this.mode = options.mode ?? resolveBootMode(options.env ?? process.env);
    this.now = options.now ?? Date.now;
    this.onDegraded = options.onDegraded;
  }

  get isSafeMode(): boolean {
    return this.mode === 'safe';
  }

  get degradedCount(): number {
    let count = 0;
    for (const state of this.states.values()) if (state.status === 'degraded') count += 1;
    return count;
  }

  /** Register a subsystem as available. Re-registering replaces the prior state. */
  register(descriptor: SubsystemDescriptor): SubsystemState {
    const state: SubsystemState = {
      id: descriptor.id,
      tier: descriptor.tier,
      status: 'ok',
      ...(descriptor.recoveryHint ? { recoveryHint: sanitizeBootMessage(descriptor.recoveryHint, 360) } : {}),
      ...(descriptor.affectedPath ? { affectedPath: sanitizeBootPath(descriptor.affectedPath) } : {}),
      updatedAt: this.now(),
    };
    this.states.set(descriptor.id, state);
    return state;
  }

  markOk(id: string, tier: SubsystemTier, details: Pick<SubsystemFailure, 'recoveryHint' | 'affectedPath'> = {}): void {
    const current = this.states.get(id);
    const recoveryHint = details.recoveryHint ?? current?.recoveryHint;
    const affectedPath = details.affectedPath ?? current?.affectedPath;
    this.states.set(id, {
      id,
      tier,
      status: 'ok',
      ...(recoveryHint ? { recoveryHint: sanitizeBootMessage(recoveryHint, 360) } : {}),
      ...(affectedPath ? { affectedPath: sanitizeBootPath(affectedPath) } : {}),
      updatedAt: this.now(),
    });
  }

  markSkipped(
    id: string,
    tier: SubsystemTier,
    details: SubsystemSkip & { recoveryHint?: string; affectedPath?: string } = {},
  ): SubsystemState {
    const state: SubsystemState = {
      id,
      tier,
      status: 'skipped',
      ...optionalFields(details),
      updatedAt: this.now(),
    };
    this.states.set(id, state);
    return state;
  }

  markDegraded(id: string, tier: SubsystemTier, details: SubsystemFailure = {}): SubsystemState {
    const state: SubsystemState = {
      id,
      tier,
      status: 'degraded',
      errorCode: normalizeBootErrorCode(details.errorCode),
      ...optionalFields({
        ...details,
        message: details.message ?? '子系统初始化失败，已继续运行。',
      }),
      updatedAt: this.now(),
    };
    this.states.set(id, state);
    try {
      this.notifyDegraded(state);
    } catch {
      // A broken diagnostic sink must never escape the bulkhead.
    }
    return state;
  }

  describe(id: string): SubsystemState | undefined {
    const state = this.states.get(id);
    return state ? { ...state } : undefined;
  }

  /** Read-only snapshot for `GET /api/boot/status`; never exposes mutable state. */
  snapshot(): BootStatusSnapshot {
    const subsystems = [...this.states.values()]
      .map((state) => ({ ...state }))
      .sort((left, right) => left.tier - right.tier);
    return {
      mode: this.mode,
      generatedAt: this.now(),
      degradedCount: subsystems.filter((state) => state.status === 'degraded').length,
      subsystems,
    };
  }

  toHealthFields(): { bootMode: BootMode; degradedCount: number } {
    return { bootMode: this.mode, degradedCount: this.degradedCount };
  }

  /**
   * Run one peripheral subsystem behind the bulkhead. Never rethrows: failures
   * become `degraded` with a redacted, bounded description and are logged with
   * structured fields so the already-listening API stays alive.
   */
  async isolate<T>(
    descriptor: SubsystemDescriptor,
    work: () => Promise<T> | T,
    options: IsolatedOptions = {},
  ): Promise<IsolatedOutcome<T>> {
    if (!this.states.has(descriptor.id)) this.register(descriptor);
    if (options.skipInSafeMode && this.isSafeMode) {
      const state = this.markSkipped(descriptor.id, descriptor.tier, {
        errorCode: options.skipErrorCode,
        message: options.skipMessage ?? '安全模式：已跳过该子系统的启动与恢复。',
        recoveryHint:
          options.skipRecoveryHint ?? descriptor.recoveryHint ?? '退出安全模式并重启桌面版后恢复；原始数据文件未改动。',
        ...(descriptor.affectedPath ? { affectedPath: descriptor.affectedPath } : {}),
      });
      return { status: 'skipped', state };
    }
    try {
      const value = await work();
      this.markOk(descriptor.id, descriptor.tier, descriptor);
      return { status: 'ok', value };
    } catch (error) {
      const described = options.describeFailure?.(error) ?? {};
      const fallbackMessage = error instanceof Error ? error.message : String(error);
      const state = this.markDegraded(descriptor.id, descriptor.tier, {
        errorCode: described.errorCode ?? bootErrorCodeFrom(error),
        message: described.message ?? sanitizeBootMessage(fallbackMessage) ?? '子系统初始化失败，已继续运行。',
        recoveryHint:
          described.recoveryHint ??
          descriptor.recoveryHint ??
          '请查看桌面日志中的结构化错误后重试；此子系统失败不会阻止主界面使用。',
        ...((described.affectedPath ?? descriptor.affectedPath)
          ? { affectedPath: described.affectedPath ?? descriptor.affectedPath }
          : {}),
      });
      return { status: 'degraded', error, state };
    }
  }

  private notifyDegraded(state: SubsystemState): void {
    this.onDegraded?.(state);
  }
}
