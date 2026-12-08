/**
 * Unified API client for Clowder AI frontend.
 *
 * - Resolves the API from desktop/runtime identity before build-time defaults
 * - Identity via HttpOnly session cookie (F156 D-1), not header self-reporting
 * - First call lazily establishes session, subsequent calls reuse the cookie
 */

import { resolveShellCopy } from '../components/shell/shell-copy';
import { readShellLanguage } from '../components/shell/shell-language';
import { useToastStore } from '../stores/toastStore';
import { apiClientCopy } from './api-client.shell-copy';

import { markApiGetGeneration } from './api-get-generation';
import { resolveApiUrl } from './api-origin';
import {
  API_HTTP_RECOVERED,
  type ApiSessionIdentity,
  apiSessionIdentity,
  observeApiSessionOwner,
} from './api-session-identity';
import { waitForPromiseWithSignal } from './bounded-fetch';
import { configureConnectionDiagnostics, scheduleConnectionDiagnosticDelivery } from './connection-diagnostics';
import { apiConnectionFailure, diagnosticFetch, recordConnectionNotice } from './connection-request-trace';
import { observeDeploymentRevisionHeader } from './deployment-revision';
import { tagSaveRequest, traceSaveTransport } from './member-save-trace';

export { resolveApiUrl } from './api-origin';

export const API_URL = resolveApiUrl();

const SESSION_BOOTSTRAP_TIMEOUT_MS = 10_000;
const API_REQUEST_TIMEOUT_MS = 30_000;

let sessionGate: Promise<void> | null = null;
let sessionRefresh: Promise<void> | null = null;
let sessionConfirmation: Promise<void> | null = null;
let sessionCsrfToken: string | null = null;
let sessionCapabilities: Record<string, unknown> | undefined;
let interruptedHttpSession: ApiSessionIdentity | null = null;
let lastSessionFailureToastAt = 0;
configureConnectionDiagnostics(API_URL, () => sessionCsrfToken);

const reportedConnectionErrors = new WeakSet<object>();
// Keep the incident latched even when its toast is manually dismissed.
let connectionFailureNotice: { id: string; unconfirmedWrite: boolean } | null = null;

/** Shared transport feedback; a lost response does not prove a mutation failed. */
export function reportApiConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error) || (error.name !== 'TypeError' && error.name !== 'TimeoutError')) return false;
  if (reportedConnectionErrors.has(error)) return true;
  reportedConnectionErrors.add(error);
  const failure = apiConnectionFailure(error);
  const unconfirmedWrite = failure?.unconfirmedWrite === true;
  const previous = connectionFailureNotice;
  const shown = !failure?.localTimeout && (!previous || (unconfirmedWrite && !previous.unconfirmedWrite));
  if (shown) {
    const t = connectionCopy();
    const message = unconfirmedWrite ? t.connectionMessage : t.connectionReadMessage;
    const toastState = useToastStore.getState();
    const existing = previous && toastState.toasts.find((toast) => toast.id === previous.id);
    if (existing) {
      useToastStore.setState((state) => ({
        toasts: state.toasts.map((toast) => (toast.id === existing.id ? { ...toast, message } : toast)),
      }));
      connectionFailureNotice = { id: existing.id, unconfirmedWrite };
    } else {
      const id = toastState.addToast({
        type: 'error',
        title: t.connectionTitle,
        message,
        duration: 0,
        pinned: true,
        passThrough: true,
      });
      connectionFailureNotice = { id, unconfirmedWrite };
    }
  }
  recordConnectionNotice(error, shown);
  return true;
}

export interface ApiFetchOptions {
  /** Mutation transport deadline. Use null only for native UI that waits for the user. */
  mutationTimeoutMs?: number | null;
  /** Suppress the global connection-failure notice for an independently handled request. */
  notifyFailure?: boolean;
  /**
   * A mutation happened while this exact GET may already be active. Attach the
   * caller to one bounded trailing generation instead of the possibly stale one.
   */
  afterCurrentGet?: boolean;
  /**
   * Carry a representation validator on this physical GET generation without
   * partitioning the exact-resource coordination key.
   */
  ifNoneMatch?: string | null;
  /** An owner-specific read cannot be shared with or retried under another observed account. */
  sessionIdentity?: ApiSessionIdentity;
}

interface GetGeneration {
  id: number;
  promise: Promise<Response>;
  resolve(response: Response): void;
  reject(error: unknown): void;
  path: string;
  init: RequestInit | undefined;
  ifNoneMatch: string | null | undefined;
  notifyFailure: boolean | undefined;
  sessionIdentity: ApiSessionIdentity | undefined;
  controller: AbortController;
  waiters: number;
}

interface GetCoordinationState {
  active: GetGeneration;
  trailing: GetGeneration | null;
}

const coordinatedGets = new Map<string, GetCoordinationState>();
let nextGetGeneration = 0;

function connectionCopy() {
  return resolveShellCopy(apiClientCopy, readShellLanguage());
}

function notifySessionFailure() {
  const now = Date.now();
  if (now - lastSessionFailureToastAt < 3000) return;
  lastSessionFailureToastAt = now;
  const t = connectionCopy();
  useToastStore.getState().addToast({
    type: 'error',
    title: t.sessionTitle,
    message: t.sessionMessage,
    duration: 6000,
  });
}

/**
 * Every physical exchange with the API, session bootstrap and refresh included, goes through
 * here so that whichever response completes first can reveal a runtime deploy (F294).
 */
async function apiTransport(path: string, init: RequestInit, timeoutMs: number | null): Promise<Response> {
  const owner = apiSessionIdentity.getSnapshot();
  const res = await diagnosticFetch(API_URL, path, init, timeoutMs);
  observeDeploymentRevisionHeader(res);
  if (
    interruptedHttpSession === owner &&
    owner === apiSessionIdentity.getSnapshot() &&
    (res.ok || res.status === 304) &&
    path.startsWith('/api/') &&
    !/^\/api\/(?:session|health|ready|diagnostics)(?:[/?]|$)/.test(path)
  ) {
    // A roster or other HTTP response is only a hint. Confirm the same browser session first.
    confirmHttpRecovery(owner);
  }
  return res;
}

export function ensureApiSession(): Promise<void> {
  if (sessionGate) return sessionGate;
  const gate = (sessionConfirmation?.then(readApiSession) ?? readApiSession())
    .then((body) => {
      if (sessionGate !== gate) return;
      sessionCsrfToken = typeof body?.csrfToken === 'string' && body.csrfToken ? body.csrfToken : null;
      sessionCapabilities = body?.capabilities;
      observeApiSessionOwner(body?.userId);
      scheduleConnectionDiagnosticDelivery();
    })
    .catch((err) => {
      if (sessionGate === gate) {
        sessionGate = null;
        sessionCsrfToken = null;
        sessionCapabilities = undefined;
        observeApiSessionOwner(null);
      }
      throw err;
    });
  sessionGate = gate;
  return gate;
}

export async function readApiSessionCapability(name: string): Promise<string | undefined> {
  let gate: Promise<void>;
  do {
    gate = ensureApiSession();
    await gate;
  } while (gate !== sessionGate);
  const value = sessionCapabilities?.[name];
  return typeof value === 'string' ? value : undefined;
}

async function readApiSession() {
  const response = await apiTransport('/api/session', { credentials: 'include' }, SESSION_BOOTSTRAP_TIMEOUT_MS);
  if (!response.ok) throw new Error(`session bootstrap failed (${response.status})`);
  return (typeof response.json === 'function' ? await response.json().catch(() => null) : null) as {
    csrfToken?: unknown;
    userId?: unknown;
    capabilities?: Record<string, unknown>;
  } | null;
}

function notifyHttpRecovery(previous: ApiSessionIdentity) {
  if (interruptedHttpSession !== previous || previous !== apiSessionIdentity.getSnapshot()) return;
  interruptedHttpSession = null;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(API_HTTP_RECOVERED));
}

function confirmHttpRecovery(owner: ApiSessionIdentity) {
  if (sessionConfirmation || sessionRefresh) return;
  const confirmedGate = sessionGate;
  sessionConfirmation = readApiSession()
    .then((body) => {
      if (sessionGate !== confirmedGate || owner !== apiSessionIdentity.getSnapshot()) return;
      if (typeof body?.userId !== 'string' || !body.userId.trim()) return;
      if (typeof body.csrfToken === 'string' && body.csrfToken) sessionCsrfToken = body.csrfToken;
      else if (body.userId !== owner.ownerUserId) sessionCsrfToken = null;
      sessionCapabilities = body.capabilities;
      observeApiSessionOwner(body.userId);
      notifyHttpRecovery(owner);
    })
    .catch(() => {})
    .finally(() => {
      sessionConfirmation = null;
    });
}

/** Revalidate the HttpOnly cookie before reporting HTTP recovery or starting a new Socket handshake.
 * Parallel surfaces share one refresh; an older bootstrap finishes first so
 * its late Set-Cookie cannot overwrite the new server's session.
 */
export function refreshApiSession(): Promise<void> {
  if (sessionRefresh) return sessionRefresh;
  const previous = sessionGate;
  const confirmation = sessionConfirmation;
  const gate = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => confirmation)
    .then(async () => {
      const previousIdentity = apiSessionIdentity.getSnapshot();
      const body = await readApiSession();
      if (sessionGate !== gate) return;
      sessionCsrfToken = typeof body?.csrfToken === 'string' && body.csrfToken ? body.csrfToken : null;
      sessionCapabilities = body?.capabilities;
      observeApiSessionOwner(body?.userId);
      scheduleConnectionDiagnosticDelivery();
      notifyHttpRecovery(previousIdentity);
    })
    .catch((err) => {
      if (sessionGate === gate) {
        sessionGate = null;
        sessionCsrfToken = null;
        sessionCapabilities = undefined;
        observeApiSessionOwner(null);
      }
      throw err;
    })
    .finally(() => {
      if (sessionRefresh === gate) sessionRefresh = null;
    });
  sessionGate = gate;
  sessionRefresh = gate;
  return gate;
}

function invalidateSession(observedGate: Promise<void>) {
  if (sessionGate === observedGate) {
    sessionGate = null;
    sessionCsrfToken = null;
    sessionCapabilities = undefined;
    observeApiSessionOwner(null);
  }
}

/**
 * Ensure mutating requests (POST/PUT/PATCH/DELETE) carry a Content-Type
 * header and body. Bare POSTs with no body receive 415 Unsupported Media
 * Type through reverse proxies (Cloudflare Tunnel → Fastify).
 *
 * Callers that already set a body (including FormData) are left untouched.
 */
function ensureBodyForMutation(init?: RequestInit): RequestInit | undefined {
  if (!init?.method) return init;
  const method = init.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return init;
  if (init.body != null) return init;
  return {
    ...init,
    headers: { 'content-type': 'application/json', ...Object.fromEntries(new Headers(init.headers)) },
    body: '{}',
  };
}

function requestMethod(init?: RequestInit): string {
  return (init?.method ?? 'GET').toUpperCase();
}

function withSessionCsrf(init?: RequestInit): RequestInit | undefined {
  const method = requestMethod(init);
  if (method === 'GET' || method === 'HEAD' || !sessionCsrfToken) return init;
  const headers = new Headers(init?.headers);
  headers.set('x-csrf-token', sessionCsrfToken);
  return { ...init, headers };
}

function exactGetKey(
  path: string,
  init: RequestInit | undefined,
  sessionIdentity: ApiSessionIdentity | undefined,
): string {
  const headers: [string, string][] = [];
  new Headers(init?.headers).forEach((value, name) => {
    headers.push([name, value]);
  });
  headers.sort(([leftName, leftValue], [rightName, rightValue]) =>
    leftName === rightName ? leftValue.localeCompare(rightValue) : leftName.localeCompare(rightName),
  );
  return JSON.stringify({
    url: `${API_URL}${path}`,
    headers,
    cache: init?.cache ?? null,
    mode: init?.mode ?? null,
    redirect: init?.redirect ?? null,
    referrer: init?.referrer ?? null,
    referrerPolicy: init?.referrerPolicy ?? null,
    integrity: init?.integrity ?? null,
    keepalive: init?.keepalive ?? null,
    sessionGeneration: sessionIdentity?.generation ?? null,
  });
}

async function performApiFetch(
  path: string,
  init?: RequestInit,
  timeoutMs: number | null = API_REQUEST_TIMEOUT_MS,
  notifyFailure = true,
  sessionIdentity?: ApiSessionIdentity,
): Promise<Response> {
  try {
    const response = await performSessionRequest(path, init, timeoutMs, notifyFailure, sessionIdentity);
    if (sessionIdentity && sessionIdentity === apiSessionIdentity.getSnapshot() && response.status >= 500) {
      interruptedHttpSession = sessionIdentity;
    }
    if (notifyFailure && connectionFailureNotice !== null) {
      const toastState = useToastStore.getState();
      const noticeId = connectionFailureNotice.id;
      const notice = toastState.toasts.find((toast) => toast.id === noticeId);
      // Any business HTTP response ends transport loss. Do not close a reader
      // that the user explicitly opened, even when the connection recovers.
      if (notice?.manualDismissOnly) {
        const title = connectionCopy().connectionRecoveredTitle;
        useToastStore.setState((state) => ({
          toasts: state.toasts.map((toast) =>
            toast.id === notice.id ? { ...toast, type: 'info' as const, title } : toast,
          ),
        }));
      } else {
        toastState.removeToast(noticeId);
      }
      connectionFailureNotice = null;
    }
    return response;
  } catch (error) {
    if (
      sessionIdentity &&
      sessionIdentity === apiSessionIdentity.getSnapshot() &&
      !init?.signal?.aborted &&
      error instanceof Error &&
      (error.name === 'TypeError' || error.name === 'TimeoutError')
    )
      interruptedHttpSession = sessionIdentity;
    if (notifyFailure && !init?.signal?.aborted) reportApiConnectionFailure(error);
    throw error;
  }
}

async function performSessionRequest(
  path: string,
  init?: RequestInit,
  timeoutMs: number | null = API_REQUEST_TIMEOUT_MS,
  notifyFailure = true,
  sessionIdentity?: ApiSessionIdentity,
): Promise<Response> {
  const checkSession = () => {
    if (sessionIdentity && apiSessionIdentity.getSnapshot() !== sessionIdentity) {
      throw new DOMException('The browser session changed.', 'AbortError');
    }
  };
  const initialSessionGate = ensureApiSession();
  await traceSaveTransport(init, 'session.wait', () => waitForPromiseWithSignal(initialSessionGate, init?.signal));
  checkSession();
  const normalized = withSessionCsrf(ensureBodyForMutation(init));
  const res = await traceSaveTransport(
    init,
    'http.attempt',
    () =>
      apiTransport(
        path,
        {
          ...normalized,
          credentials: 'include',
        },
        timeoutMs,
      ),
    1,
  );
  if (res.status !== 401) return res;

  // Session expired (API restart, cookie cleared). Re-establish and retry once.
  checkSession();
  invalidateSession(initialSessionGate);
  const refreshedSessionGate = ensureApiSession();
  await traceSaveTransport(init, 'session.refresh', () => waitForPromiseWithSignal(refreshedSessionGate, init?.signal));
  checkSession();
  const refreshed = withSessionCsrf(ensureBodyForMutation(init));
  const retryRes = await traceSaveTransport(
    init,
    'http.attempt',
    () =>
      apiTransport(
        path,
        {
          ...refreshed,
          credentials: 'include',
        },
        timeoutMs,
      ),
    2,
  );
  if (retryRes.status === 401 && notifyFailure) notifySessionFailure();
  return retryRes;
}

function createGetGeneration(
  path: string,
  init: RequestInit | undefined,
  ifNoneMatch: string | null | undefined,
  notifyFailure: boolean | undefined,
  sessionIdentity: ApiSessionIdentity | undefined,
): GetGeneration {
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Response>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const controller = new AbortController();
  return {
    id: ++nextGetGeneration,
    promise,
    resolve,
    reject,
    path,
    init: { ...init, signal: controller.signal },
    ifNoneMatch,
    notifyFailure,
    sessionIdentity,
    controller,
    waiters: 0,
  };
}

function physicalGetInit(generation: GetGeneration): RequestInit | undefined {
  const validator = generation.ifNoneMatch;
  if (!validator) return generation.init;
  const headers = new Headers(generation.init?.headers);
  headers.set('if-none-match', validator);
  return { ...generation.init, headers };
}

function startGetGeneration(key: string, state: GetCoordinationState, generation: GetGeneration): void {
  void performApiFetch(
    generation.path,
    physicalGetInit(generation),
    undefined,
    generation.notifyFailure,
    generation.sessionIdentity,
  )
    .then(generation.resolve, generation.reject)
    .finally(() => finishGetGeneration(key, state, generation));
}

function finishGetGeneration(key: string, state: GetCoordinationState, generation: GetGeneration): void {
  if (coordinatedGets.get(key) !== state || state.active !== generation) return;
  const trailing = state.trailing;
  if (!trailing) {
    coordinatedGets.delete(key);
    return;
  }
  state.active = trailing;
  state.trailing = null;
  startGetGeneration(key, state, trailing);
}

async function coordinatedGet(
  path: string,
  init: RequestInit | undefined,
  afterCurrentGet: boolean,
  ifNoneMatch: string | null | undefined,
  notifyFailure: boolean | undefined,
  sessionIdentity: ApiSessionIdentity | undefined,
): Promise<Response> {
  const key = exactGetKey(path, init, sessionIdentity);
  let state = coordinatedGets.get(key);
  let generation: GetGeneration;

  if (!state) {
    generation = createGetGeneration(path, init, ifNoneMatch, notifyFailure, sessionIdentity);
    state = { active: generation, trailing: null };
    coordinatedGets.set(key, state);
    startGetGeneration(key, state, generation);
  } else if (afterCurrentGet) {
    state.trailing ??= createGetGeneration(path, init, ifNoneMatch, notifyFailure, sessionIdentity);
    generation = state.trailing;
  } else {
    generation = state.active;
  }

  generation.waiters += 1;
  let waiting = true;
  const release = () => {
    if (!waiting) return;
    waiting = false;
    generation.waiters -= 1;
    if (generation.waiters === 0 && init?.signal?.aborted) {
      generation.controller.abort();
      if (state.trailing === generation) state.trailing = null;
      else finishGetGeneration(key, state, generation);
    }
  };
  // Detach synchronously: a remount in this turn must join a fresh generation.
  init?.signal?.addEventListener('abort', release, { once: true });
  try {
    const response = await waitForPromiseWithSignal(generation.promise, init?.signal);
    const clone = response.clone();
    markApiGetGeneration(clone, generation.id);
    return clone;
  } finally {
    init?.signal?.removeEventListener('abort', release);
    release();
  }
}

/**
 * Fetch wrapper with session-cookie identity.
 *
 * On 401, re-establishes the session cookie and retries once.
 * This handles API restarts (in-memory session store cleared)
 * without requiring a manual page refresh.
 *
 * @param path - API path starting with '/' (e.g. '/api/messages')
 * @param init - Standard RequestInit options
 * @param options - GET generation coordination or a mutation transport deadline
 */
export async function apiFetch(path: string, init?: RequestInit, options?: ApiFetchOptions): Promise<Response> {
  init = tagSaveRequest(init);
  if (init?.signal?.aborted) {
    throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }
  if (requestMethod(init) === 'GET') {
    return coordinatedGet(
      path,
      init,
      options?.afterCurrentGet === true,
      options?.ifNoneMatch,
      options?.notifyFailure,
      options?.sessionIdentity,
    );
  }
  return performApiFetch(path, init, options?.mutationTimeoutMs, options?.notifyFailure, options?.sessionIdentity);
}

/** Best-effort timing delivery recovers stale sessions without showing diagnostic-only failures to the user. */
export function sendMemberSaveDiagnostics(init: RequestInit): Promise<Response> {
  return performApiFetch('/api/diagnostics/member-save', init, API_REQUEST_TIMEOUT_MS, false);
}
