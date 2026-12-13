import type { ApprovalHubItem } from '@cat-cafe/shared';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';

interface PendingReadState {
  items: ApprovalHubItem[];
  count: number;
  isLoading: boolean;
  error: string | null;
  pendingOwnerUserId: string | null;
  pendingReadAvailable: boolean;
  /** Safe 503 reason, when the last pending read refused to be a projection. */
  pendingReadFailureCode: string | null;
  /** Earliest time the single expiry probe may read; null when the lane is healthy. */
  pendingReadRetryAt: number | null;
  pendingRequestVersion: number;
  fetchPending: () => Promise<void>;
}
type SetPending = (
  update: Partial<PendingReadState> | ((state: PendingReadState) => Partial<PendingReadState>),
) => void;

const RETRY_BASE_MS = 1_000;
const RETRY_UNAVAILABLE_BASE_MS = 4_000;
const RETRY_MAX_MS = 30_000;
const RETRYABLE_FAILURE_CODES = new Set(['APPROVAL_HISTORY_PREPARING', 'memory_plugin_starting']);

export const PENDING_READ_UNAVAILABLE_MESSAGE = 'Approval pending is temporarily unavailable';

export interface PendingReadAvailability {
  pendingReadFailureCode?: string | null;
  pendingReadRetryAt?: number | null;
}

/** A refused projection left cached cards behind; decisions must wait for a canonical read. */
export function isPendingReadStale(state: PendingReadAvailability): boolean {
  return Boolean(state.pendingReadFailureCode) || (state.pendingReadRetryAt ?? null) !== null;
}

interface PendingReadBreaker {
  owner: string | null;
  failures: number;
  retryAt: number;
}

/** One synchronization point for the existing pending store. Display consumers join; writer confirmations remain fresh. */
export function createApprovalPendingRead(set: SetPending, get: () => PendingReadState) {
  /** The newest requested read; its owner keeps superseded callers from waiting on another account. */
  let latestPendingRead: { owner: string | null; promise: Promise<void> } | undefined;
  let pendingEventsInstalled = false;
  let breaker: PendingReadBreaker = { owner: null, failures: 0, retryAt: 0 };
  let probeSequence = 0;
  let pendingProbe: { owner: string | null; token: number; timer: ReturnType<typeof setTimeout> } | undefined;

  function installPendingReadEvents() {
    if (pendingEventsInstalled || typeof window === 'undefined') return;
    pendingEventsInstalled = true;
    let queued = false;
    const invalidate = () => {
      if (queued) return;
      queued = true;
      actions.invalidatePending();
      queueMicrotask(() => {
        queued = false;
      });
    };
    for (const name of [
      'cat-cafe:proposal-updated',
      'cat-cafe:proposal-created',
      'cat-cafe:runtime-interaction-updated',
    ])
      window.addEventListener(name, invalidate);
  }

  /** Session identity is authoritative; the last explicit owner is only a fallback. */
  function currentOwner(): string | null {
    return apiSessionIdentity.getSnapshot().ownerUserId ?? get().pendingOwnerUserId;
  }

  function ownerStillCurrent(owner: string | null): boolean {
    return owner === null || currentOwner() === owner;
  }

  function cancelPendingProbe(): void {
    probeSequence += 1;
    if (!pendingProbe) return;
    clearTimeout(pendingProbe.timer);
    pendingProbe = undefined;
  }

  function resetBreaker(owner: string | null): void {
    if (breaker.owner === owner) return;
    cancelPendingProbe();
    breaker = { owner, failures: 0, retryAt: 0 };
  }

  function openBreaker(owner: string | null, code: string | null): void {
    resetBreaker(owner);
    breaker.failures += 1;
    const base = code && RETRYABLE_FAILURE_CODES.has(code) ? RETRY_BASE_MS : RETRY_UNAVAILABLE_BASE_MS;
    const retryAt = Math.min(RETRY_MAX_MS, base * 2 ** (breaker.failures - 1));
    breaker.retryAt = Date.now() + retryAt;
  }

  function closeBreaker(owner: string | null): void {
    cancelPendingProbe();
    breaker = { owner, failures: 0, retryAt: 0 };
  }

  async function failureCode(res: Response): Promise<string | null> {
    try {
      const body = (await res.json()) as { code?: unknown } | null;
      return body && typeof body.code === 'string' ? body.code : null;
    } catch {
      return null;
    }
  }

  /**
   * Schedule at most one expiry probe for the current breaker window. Callers never wait for the
   * cooldown: the timer fires the read, and a still-unavailable answer opens the next window without
   * starting another timer, so an idle outage is not polled forever.
   */
  function scheduleProbe(owner: string | null): boolean {
    resetBreaker(owner);
    // A timer or a physical probe already represents this owner's next attempt.
    if (pendingProbe?.owner === owner) return true;
    if (breaker.retryAt === 0) return false;
    cancelPendingProbe();
    const token = ++probeSequence;
    const timer = setTimeout(
      () => {
        if (pendingProbe?.token !== token) return;
        if (!ownerStillCurrent(owner)) {
          pendingProbe = undefined;
          return;
        }
        resetBreaker(currentOwner());
        if (breaker.retryAt > Date.now()) {
          pendingProbe = undefined;
          return;
        }
        breaker.retryAt = 0;
        // Keep the probe marker until the read settles so a surface asking during
        // the physical request returns unavailable instead of starting a twin read.
        void performPendingRead().finally(() => {
          if (pendingProbe?.token === token) pendingProbe = undefined;
        });
      },
      Math.max(0, breaker.retryAt - Date.now()),
    );
    pendingProbe = { owner, token, timer };
    return true;
  }

  async function performPendingRead(itemsAtRequest = get().items): Promise<void> {
    const requestVersion = get().pendingRequestVersion + 1;
    const requestIdentity = apiSessionIdentity.getSnapshot();
    const owner = requestIdentity.ownerUserId ?? get().pendingOwnerUserId;
    // A null owner is still bootstrapping: leave the session fence to apiFetch's bootstrap,
    // then verify the response's canonical owner against the owner observed at completion.
    const readOptions = {
      afterCurrentGet: true,
      ...(requestIdentity.ownerUserId ? { sessionIdentity: requestIdentity } : {}),
    };
    const read = (async () => {
      set({
        pendingRequestVersion: requestVersion,
        pendingOwnerUserId: owner,
        isLoading: true,
        pendingReadAvailable: false,
        error: null,
      });
      try {
        // A refresh can follow a proposal event or decision while an earlier
        // read is still in flight. Join the bounded trailing generation so its
        // pre-change snapshot cannot satisfy the new refresh.
        const res = await apiFetch('/api/approval-hub/pending', undefined, readOptions);
        if (!res.ok) {
          if (get().pendingRequestVersion !== requestVersion) return;
          if (!ownerStillCurrent(owner)) return;
          if (res.status === 503) {
            const code = await failureCode(res);
            if (get().pendingRequestVersion !== requestVersion) return;
            // A refused projection is not an empty projection: keep the last known items
            // and count, surface a safe reason, and let one backed-off probe recover.
            openBreaker(owner, code);
            set({
              error: PENDING_READ_UNAVAILABLE_MESSAGE,
              isLoading: false,
              pendingReadAvailable: false,
              pendingReadFailureCode: code,
              pendingReadRetryAt: breaker.retryAt,
            });
            // Schedule the single expiry probe for this window. A probe that fails again keeps its
            // marker until it settles, so this call is a no-op and cannot become a polling loop.
            scheduleProbe(owner);
            return;
          }
          throw new Error(`Failed to fetch: ${res.status}`);
        }
        const data = (await res.json()) as {
          items: ApprovalHubItem[];
          count: number;
          identity?: { ownerUserId: string };
        };
        if (get().pendingRequestVersion !== requestVersion) return;
        if (!ownerStillCurrent(owner)) return;
        const observedOwner = data.identity?.ownerUserId ?? owner;
        const current = currentOwner();
        if (current && observedOwner && observedOwner !== current) throw new Error('Pending approval owner mismatch');
        if (
          owner &&
          ((data.identity && data.identity.ownerUserId !== owner) ||
            data.items.some((item) => item.ownerUserId !== owner))
        )
          throw new Error('Pending approval owner mismatch');
        // A decision may have removed or updated an item after this read was requested.
        // Re-read canonical state rather than restoring the pre-decision snapshot. This
        // bypasses the breaker gate on purpose: a probe still owns the marker, so going
        // through fetchPending() would be a no-op and leave the store stuck loading.
        if (get().items !== itemsAtRequest) return performPendingRead();
        closeBreaker(owner);
        set({
          items: data.items,
          count: data.count,
          pendingOwnerUserId: data.identity?.ownerUserId ?? owner,
          isLoading: false,
          pendingReadAvailable: true,
          pendingReadFailureCode: null,
          pendingReadRetryAt: null,
        });
      } catch (err) {
        if (get().pendingRequestVersion !== requestVersion) return;
        if (!ownerStillCurrent(owner)) return;
        // A failed read cannot prove a refused projection canonical. Keep an existing
        // stale window so the next demand still returns at once; only a success clears it.
        const stale = isPendingReadStale(get());
        if (stale) {
          breaker = {
            owner,
            failures: breaker.owner === owner ? breaker.failures : 0,
            retryAt: Math.max(Date.now(), get().pendingReadRetryAt ?? 0),
          };
        } else {
          closeBreaker(owner);
        }
        set({
          error: err instanceof Error ? err.message : 'Unknown error',
          isLoading: false,
          pendingReadAvailable: false,
          ...(stale ? {} : { pendingReadFailureCode: null, pendingReadRetryAt: null }),
        });
      }
    })();
    if (get().pendingRequestVersion === requestVersion) latestPendingRead = { owner, promise: read };
    let observed = read;
    await observed;
    // An earlier physical response cannot complete a caller while a newer canonical
    // read for the same owner is still pending. Another account's read is independent
    // and must never make this caller wait on that account.
    while (latestPendingRead && latestPendingRead.promise !== observed) {
      if (latestPendingRead.owner !== owner) return;
      observed = latestPendingRead.promise;
      await observed;
    }
  }

  const actions = {
    invalidatePending: () => {
      // Cancel any wake-up so it cannot read for the invalidated owner; the stale
      // projection stays marked unavailable until a new canonical read succeeds.
      cancelPendingProbe();
      latestPendingRead = undefined;
      set((state) => ({
        pendingRequestVersion: state.pendingRequestVersion + 1,
        pendingReadAvailable: false,
        isLoading: false,
      }));
    },
    fetchPending: async () => {
      installPendingReadEvents();
      const owner = currentOwner();
      // Snapshot at request time: a decision taken after this call must veto the response.
      const itemsAtRequest = get().items;
      // An open breaker returns at once. The single expiry probe, not this caller, performs the read.
      if (scheduleProbe(owner)) return;
      await performPendingRead(itemsAtRequest);
    },

    ensurePending: async (owner: string) => {
      const state = get();
      // Account isolation: a new explicit owner must never keep the previous owner's
      // cards on screen while the first read for the new owner is still pending.
      if (state.pendingOwnerUserId && state.pendingOwnerUserId !== owner) {
        set({
          items: [],
          count: 0,
          pendingReadAvailable: false,
          pendingReadFailureCode: null,
          pendingReadRetryAt: null,
        });
      }
      const current = get();
      if (
        current.pendingReadAvailable &&
        !current.isLoading &&
        (!current.pendingOwnerUserId || current.pendingOwnerUserId === owner) &&
        current.items.every((item) => item.ownerUserId === owner)
      ) {
        if (!current.pendingOwnerUserId) set({ pendingOwnerUserId: owner });
        return;
      }
      // During an outage the caller returns immediately; the cached cards stay visible but stale.
      if (scheduleProbe(owner)) return;
      if (current.isLoading && current.pendingOwnerUserId === owner && latestPendingRead) {
        await latestPendingRead.promise;
        return;
      }
      set({ pendingOwnerUserId: owner });
      await get().fetchPending();
    },
  };
  return actions;
}
