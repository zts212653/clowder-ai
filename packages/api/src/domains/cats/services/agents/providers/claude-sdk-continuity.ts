/**
 * F296: the Claude Agent SDK's pre-prompt continuity seam.
 *
 * Probe (Claude Code 2.1.328, agent SDK 0.3.285, offline fake API; see
 * docs/features/evidence/F296/claude-sdk-continuity-probe.md): when a
 * `SessionStart` hook with matcher `startup|resume` is registered, the CLI loads
 * the requested transcript, then emits `system/hook_started` named
 * `SessionStart:startup` or `SessionStart:resume` carrying the session id — all
 * strictly before it reads the first stdin user message. A missing, empty or
 * corrupt transcript ends in `result error_during_execution` and never emits
 * `SessionStart:resume`. With no matching hook registered (or
 * `disableAllHooks: true`) the event is not emitted at all.
 *
 * The verdict is therefore read from what the provider said about the session
 * it actually loaded, never from the id we asked for.
 *
 * The wait ends at the SDK initialize response, not at a stream frame: a client
 * may send nothing until it has read stdin. The CLI writes the announcement
 * before that response, and the SDK reads its stdout in order, so once the
 * response has resolved an announcement is already buffered. A bounded
 * microtask drain then decides between the announcement and `unavailable`.
 * A rejected initialize or a result first is a failed launch: no verdict.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentServiceOptions, ProviderContinuityEvidence } from '../../types.js';

/** A no-op command: the hook exists only so the CLI announces the session it loaded. */
const MARKER_COMMAND = 'exit 0';
const MARKER_MATCHER = 'startup|resume';

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Append the marker after composition so operator settings cannot drop it. */
export function withClaudeContinuityMarkerHook(settings: string | undefined, cwd = process.cwd()): string {
  let document: Record<string, unknown> = {};
  if (settings !== undefined) {
    try {
      const text = settings.trim().startsWith('{') ? settings : readFileSync(resolve(cwd, settings), 'utf8');
      document = record(JSON.parse(text));
    } catch {
      throw new Error('cli_config_args_settings_invalid');
    }
  }
  const hooks = record(document.hooks);
  return JSON.stringify({
    ...document,
    // The seam fails closed without the event, so a disabled hook layer must not
    // silently turn every invocation cold. Host security hooks already force this.
    disableAllHooks: false,
    hooks: {
      ...hooks,
      SessionStart: [
        ...(Array.isArray(hooks.SessionStart) ? hooks.SessionStart : []),
        { matcher: MARKER_MATCHER, hooks: [{ type: 'command', command: MARKER_COMMAND, timeout: 5 }] },
      ],
    },
  });
}

/**
 * Read the session the provider announced before stdin, if this event is that
 * announcement. Anything else (including `SessionStart:compact`) is not.
 */
export interface ClaudeSessionStartAnnouncement {
  readonly source: 'startup' | 'resume';
  readonly sessionId: string;
}

export function claudeSessionStartAnnouncement(
  event: Record<string, unknown>,
): ClaudeSessionStartAnnouncement | undefined {
  if (event.type !== 'system' || event.subtype !== 'hook_started') return undefined;
  if (event.hook_event !== 'SessionStart') return undefined;
  const sessionId = event.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  if (event.hook_name === 'SessionStart:startup') return { source: 'startup', sessionId };
  if (event.hook_name === 'SessionStart:resume') return { source: 'resume', sessionId };
  return undefined;
}

/** Normalize the announcement against what we requested; never trust the request alone. */
export function claudeContinuityEvidence(
  requestedRuntimeSessionId: string | undefined,
  announcement: ClaudeSessionStartAnnouncement | undefined,
): ProviderContinuityEvidence {
  if (!announcement) return { kind: 'unavailable', reason: 'signal_unavailable' };
  if (!requestedRuntimeSessionId) {
    return announcement.source === 'startup'
      ? { kind: 'started', runtimeSessionId: announcement.sessionId }
      : { kind: 'unavailable', reason: 'binding_mismatch' };
  }
  if (announcement.source === 'resume' && announcement.sessionId === requestedRuntimeSessionId) {
    return { kind: 'resumed', requestedRuntimeSessionId, runtimeSessionId: announcement.sessionId };
  }
  return { kind: 'mismatched', requestedRuntimeSessionId, runtimeSessionId: announcement.sessionId };
}

/**
 * The seam may only claim `resumed` where a wrong claim stays bounded: the
 * authoritative compaction hooks must ride on this launch, so a compaction
 * inside the resumed session still retires the epoch. Watcher and scoped-member
 * captures drop those hooks and keep their hook-disabled settings; read-only
 * launches keep their composed settings. These settle cold before launch.
 */
export function claudeContinuitySeamEligible(options: AgentServiceOptions | undefined): boolean {
  const mode = options?.toolExecutionPolicy?.mode;
  if (mode === 'read_only' || mode === 'watcher_panel' || mode === 'plugin_native') return false;
  if (options?.pluginNativeLaunch) return false;
  return options?.claudeCompactionHooks !== undefined;
}

export interface ClaudeContinuityObservation {
  /** Absent when the launch failed or ended first: nothing may be settled or sent. */
  readonly evidence?: ProviderContinuityEvidence;
  /** Frames already read, in stream order; process them before reading on. */
  readonly buffered: readonly unknown[];
  /** A read still in flight. Await it instead of starting another read. */
  readonly pending?: Promise<IteratorResult<unknown>>;
  /**
   * Present when initialize rejected. Nothing was sent, so no read can be
   * waiting on a model turn: each later read is bounded and, if the provider
   * stays silent, this error is what surfaces (not the Host's timeout).
   */
  readonly launchError?: unknown;
}

/**
 * After a failed launch, a provider error the CLI already wrote (e.g. the
 * missing-session result) is queued in the SDK and surfaces within
 * microtasks; this short window lets it through first. A provider that keeps
 * stdout open and silent then gets the initialize error, not the Host timeout.
 */
export const CLAUDE_FAILED_LAUNCH_GRACE_MS = 50;

const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

type Boundary = { state: 'pending' | 'resolved' | 'rejected'; error?: unknown; readonly settled: Promise<void> };
type Step =
  | { readonly kind: 'frame'; readonly result: IteratorResult<unknown> }
  | { readonly kind: 'failed' | 'boundary' | 'quiet' };

function initializeBoundary(initialized: Promise<unknown>): Boundary {
  const boundary: Boundary = {
    state: 'pending',
    settled: initialized.then(
      () => {
        boundary.state = 'resolved';
      },
      (error: unknown) => {
        boundary.state = 'rejected';
        boundary.error = error ?? new Error('claude_sdk_initialize_rejected');
      },
    ),
  };
  return boundary;
}

/**
 * Before the boundary settles, wait for it or a frame. After it resolved, frames
 * the CLI wrote before its initialize response are already in the SDK queue and
 * surface within microtasks; one quiet macrotask means there is no announcement.
 */
function nextStep(pending: Promise<IteratorResult<unknown>>, boundary: Boundary): Promise<Step> {
  const frame = pending.then(
    (result): Step => ({ kind: 'frame', result }),
    (): Step => ({ kind: 'failed' }),
  );
  const other =
    boundary.state === 'pending'
      ? boundary.settled.then((): Step => ({ kind: 'boundary' }))
      : nextMacrotask().then((): Step => ({ kind: 'quiet' }));
  return Promise.race([frame, other]);
}

function readNext(frames: AsyncIterator<unknown>): Promise<IteratorResult<unknown>> {
  const next = frames.next();
  // A late rejection is surfaced by whoever awaits it; never left unhandled.
  void next.catch(() => {});
  return next;
}

/**
 * Read frames until the launch completed (initialize resolved) and either the
 * provider announced its session or stayed quiet. Never waits on a frame alone:
 * a client may emit nothing until it has read stdin.
 *
 * A failed launch outranks everything: once initialize rejects, an early
 * announcement or a quiet stream yields no verdict, so nothing is sent.
 */
export async function observeClaudeContinuity(input: {
  readonly frames: AsyncIterator<unknown>;
  readonly initialized: Promise<unknown> | undefined;
  readonly requestedRuntimeSessionId?: string;
}): Promise<ClaudeContinuityObservation> {
  const buffered: unknown[] = [];
  const evidence = (seen?: ClaudeSessionStartAnnouncement) =>
    claudeContinuityEvidence(input.requestedRuntimeSessionId, seen);
  let pending = readNext(input.frames);
  if (!input.initialized) return { evidence: evidence(), buffered, pending };
  const boundary = initializeBoundary(input.initialized);
  let announcement: ClaudeSessionStartAnnouncement | undefined;
  for (;;) {
    const verdict = launchVerdict(boundary, announcement);
    if (verdict === 'failed') return { buffered, pending, launchError: boundary.error };
    if (verdict === 'announced') return { evidence: evidence(announcement), buffered, pending };
    const step = await nextStep(pending, boundary);
    if (step.kind === 'boundary') continue;
    if (step.kind === 'quiet') return { evidence: evidence(), buffered, pending };
    if (step.kind !== 'frame' || step.result.done) return endedLaunch(step, buffered, pending);
    buffered.push(step.result.value);
    const frame = record(step.result.value);
    // A result before the launch completed is a rejected launch (missing transcript).
    if (frame.type === 'result') return { buffered };
    announcement ??= claudeSessionStartAnnouncement(frame);
    pending = readNext(input.frames);
  }
}

/**
 * A failed read or an ended stream is a failed launch: no verdict. The rejected
 * read is handed back so the replay rethrows the provider's own error (e.g. a
 * missing session, which the Host classifies to recover); an ended stream has
 * nothing left to read.
 */
function endedLaunch(
  step: Step,
  buffered: readonly unknown[],
  pending: Promise<IteratorResult<unknown>>,
): ClaudeContinuityObservation {
  return step.kind === 'failed' ? { buffered, pending } : { buffered };
}

function launchVerdict(
  boundary: Boundary,
  announcement: ClaudeSessionStartAnnouncement | undefined,
): 'failed' | 'announced' | 'open' {
  if (boundary.state === 'rejected') return 'failed';
  return boundary.state === 'resolved' && announcement ? 'announced' : 'open';
}

function boundedRead(
  next: Promise<IteratorResult<unknown>>,
  launchError: unknown,
  graceMs: number,
): Promise<IteratorResult<unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(launchError), graceMs);
  });
  return Promise.race([next, silent]).finally(() => clearTimeout(timer));
}

/** Hand the frames read during observation back to the ordinary consumer, in order. */
export async function* replayClaudeFrames(
  observed: Pick<ClaudeContinuityObservation, 'buffered' | 'pending' | 'launchError'>,
  frames: AsyncIterator<unknown>,
  graceMs = CLAUDE_FAILED_LAUNCH_GRACE_MS,
): AsyncGenerator<unknown> {
  try {
    for (const frame of observed.buffered) yield frame;
    let next = observed.pending ?? frames.next();
    for (;;) {
      const result = await (observed.launchError === undefined
        ? next
        : boundedRead(next, observed.launchError, graceMs));
      if (result.done) return;
      yield result.value;
      next = frames.next();
    }
  } finally {
    // Same close as breaking a for-await over the query, but never awaited: a
    // read may still be in flight, and only the caller's query.close() ends it.
    void Promise.resolve(frames.return?.()).catch(() => {});
  }
}
