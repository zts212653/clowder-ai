import type { ApprovalHubItem, EntityConflictResolutionRequest } from '@cat-cafe/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anchoredApprovalNavigation } from '@/test-support/approval-navigation';

const { apiFetch, identity } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  identity: { ownerUserId: 'owner-1' as string | null },
}));
vi.mock('@/utils/api-client', () => ({ apiFetch }));
vi.mock('@/utils/api-session-identity', () => ({
  apiSessionIdentity: {
    getSnapshot: () => ({ ownerUserId: identity.ownerUserId }),
    subscribe: () => () => undefined,
  },
}));

import { PENDING_READ_UNAVAILABLE_MESSAGE } from '../approval-pending-read';
import { useApprovalHubStore } from '../approvalHubStore';

function card(proposalId: string, ownerUserId = 'owner-1'): ApprovalHubItem {
  return {
    proposalId,
    sourceFeatureId: 'F260',
    navigation: anchoredApprovalNavigation('thread-1'),
    requesterCatId: 'codex',
    ownerUserId,
    resolution: 'open',
    materialization: { state: 'not_started' },
    summary: 'Entity proposal',
    detail: { entityId: 'concept:one' },
    inlineApprovable: true,
    createdAt: 10,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const starting = () => response({ statusCode: 503, code: 'APPROVAL_HISTORY_PREPARING' }, 503);
const RESOLVE: EntityConflictResolutionRequest = { action: 'merge-aliases', fingerprint: 'a'.repeat(64) };

const state = () => useApprovalHubStore.getState();

describe('approval pending projection outage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    identity.ownerUserId = 'owner-1';
    apiFetch.mockReset();
    useApprovalHubStore.setState({
      items: [card('existing')],
      count: 1,
      isLoading: false,
      error: null,
      pendingOwnerUserId: 'owner-1',
      pendingReadAvailable: false,
      pendingReadFailureCode: null,
      pendingReadRetryAt: null,
      pendingRequestVersion: 0,
      decisionAttempts: {},
    });
  });
  afterEach(async () => {
    useApprovalHubStore.setState({
      items: [],
      count: 0,
      isLoading: false,
      error: null,
      pendingOwnerUserId: null,
      pendingReadAvailable: false,
      pendingReadFailureCode: null,
      pendingReadRetryAt: null,
      decisionAttempts: {},
    });
    apiFetch.mockReset();
    apiFetch.mockResolvedValue(response({ items: [], count: 0 }));
    // A fresh owner cancels any timer left behind and resets the internal breaker window.
    identity.ownerUserId = 'owner-test-reset';
    await state().ensurePending('owner-test-reset');
    identity.ownerUserId = 'owner-1';
    useApprovalHubStore.setState({
      items: [],
      count: 0,
      isLoading: false,
      error: null,
      pendingOwnerUserId: null,
      pendingReadAvailable: false,
      pendingReadFailureCode: null,
      pendingReadRetryAt: null,
      pendingRequestVersion: 0,
      decisionAttempts: {},
    });
    vi.useRealTimers();
  });

  it('keeps the last known cards and count on 503, returns at once, and recovers on one expiry probe', async () => {
    apiFetch
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(response({ items: [card('fresh')], count: 1 }))
      .mockResolvedValueOnce(response({ items: [card('fresh')], count: 1 }));

    await state().fetchPending();
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/approval-hub/pending',
      undefined,
      expect.objectContaining({
        afterCurrentGet: true,
        sessionIdentity: expect.objectContaining({ ownerUserId: 'owner-1' }),
      }),
    );
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().pendingReadFailureCode).toBe('APPROVAL_HISTORY_PREPARING');
    expect(state().pendingReadRetryAt).toBeGreaterThan(Date.now());

    let returned = false;
    const joined = Promise.all([
      state().ensurePending('owner-1'),
      state().ensurePending('owner-1'),
      state().fetchPending(),
    ]).then(() => {
      returned = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).toBe(true);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().isLoading).toBe(false);

    await vi.advanceTimersByTimeAsync(1_100);
    await joined;
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([card('fresh')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(true);
    expect(state().pendingReadFailureCode).toBeNull();
    expect(state().pendingReadRetryAt).toBeNull();

    const healthy = state().fetchPending();
    expect(apiFetch).toHaveBeenCalledTimes(3);
    await healthy;
  });

  it('refuses decisions against the stale projection until a successful canonical read', async () => {
    apiFetch
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(response({ items: [card('existing')], count: 1 }))
      .mockResolvedValueOnce(response({}));

    await state().fetchPending();
    expect(await state().rejectProposal('existing')).toBe(false);
    await state().approveProposal('existing');
    await state().resolveEntityConflict('existing', RESOLVE);

    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().error).toBe(PENDING_READ_UNAVAILABLE_MESSAGE);
    expect(state().decisionAttempts.existing?.state).toMatchObject({ phase: 'client_validation' });

    await state().ensurePending('owner-1');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(state().pendingReadAvailable).toBe(true);

    await state().approveProposal('existing');
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(state().items).toEqual([]);
    expect(state().count).toBe(0);
  });

  it('keeps one bounded probe per timer window and does not poll after it fails', async () => {
    apiFetch
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(response({ items: [card('fresh')], count: 1 }));

    await state().fetchPending();
    await Promise.all([state().ensurePending('owner-1'), state().ensurePending('owner-1')]);
    await state().fetchPending();
    expect(apiFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().pendingReadFailureCode).toBe('APPROVAL_HISTORY_PREPARING');
    expect(state().pendingReadRetryAt).toBeGreaterThan(Date.now());

    // The failed probe is not a success: the stale cards still cannot be decided.
    expect(await state().rejectProposal('existing')).toBe(false);
    expect(apiFetch).toHaveBeenCalledTimes(2);

    // A failed probe extends the window but must not start another timer by itself.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apiFetch).toHaveBeenCalledTimes(2);

    // A later demand schedules one immediate probe because the old window has expired.
    const next = state().ensurePending('owner-1');
    await next;
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(state().items).toEqual([card('fresh')]);
    expect(state().pendingReadAvailable).toBe(true);
  });

  it('cancels the old owner probe on a switch and reads the new owner without waiting', async () => {
    const switched = deferred<Response>();
    apiFetch.mockResolvedValueOnce(starting()).mockImplementationOnce(() => switched.promise);

    await state().fetchPending();
    await state().ensurePending('owner-1');
    expect(apiFetch).toHaveBeenCalledTimes(1);

    identity.ownerUserId = 'owner-2';
    const current = state().ensurePending('owner-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([]);
    expect(state().count).toBe(0);

    switched.resolve(response({ items: [card('owner-2-card', 'owner-2')], count: 1 }));
    await current;
    expect(state().items).toEqual([card('owner-2-card', 'owner-2')]);
    expect(state().count).toBe(1);
    expect(state().pendingOwnerUserId).toBe('owner-2');
    expect(state().pendingReadAvailable).toBe(true);

    // The old owner's timer was cancelled, so no third read can land for it.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('discards an older owner response after the account switched', async () => {
    const older = deferred<Response>();
    const newer = deferred<Response>();
    apiFetch.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

    const stale = state().fetchPending();
    // The older GET must be genuinely in flight before the account switches; the fence
    // protects a response that was already requested under the previous owner.
    await vi.advanceTimersByTimeAsync(0);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    identity.ownerUserId = 'owner-2';
    const current = state().ensurePending('owner-2');
    expect(state().items).toEqual([]);
    expect(state().count).toBe(0);

    older.resolve(response({ items: [card('owner-1-card', 'owner-1')], count: 1 }));
    await stale;
    expect(state().items).toEqual([]);
    expect(state().pendingReadAvailable).toBe(false);

    newer.resolve(response({ items: [card('owner-2-card', 'owner-2')], count: 1 }));
    await current;
    expect(state().items).toEqual([card('owner-2-card', 'owner-2')]);
    expect(state().count).toBe(1);
    expect(state().pendingOwnerUserId).toBe('owner-2');
    expect(state().pendingReadAvailable).toBe(true);
  });

  it('resets the backoff for a different account instead of delaying its first read', async () => {
    apiFetch
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(response({ items: [card('owner-2-card', 'owner-2')], count: 1 }));

    await state().fetchPending();
    identity.ownerUserId = 'owner-2';
    await state().ensurePending('owner-2');

    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([card('owner-2-card', 'owner-2')]);
    expect(state().pendingReadAvailable).toBe(true);
  });

  it('does not open a backoff for a non-503 transport failure', async () => {
    apiFetch.mockRejectedValueOnce(new Error('offline'));

    await state().fetchPending();

    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().error).toBe('offline');
    expect(state().pendingReadFailureCode).toBeNull();
    expect(state().pendingReadRetryAt).toBeNull();
  });

  it('starts a healthy fetchPending without a microtask delay', async () => {
    apiFetch.mockResolvedValueOnce(response({ items: [card('fresh')], count: 1 }));

    const read = state().fetchPending();

    // The physical GET and the loading state happen before the caller yields.
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(state().isLoading).toBe(true);
    await read;
    expect(state().items).toEqual([card('fresh')]);
    expect(state().pendingReadAvailable).toBe(true);
  });

  it('returns at once while the single expiry probe is still in flight', async () => {
    const probe = deferred<Response>();
    apiFetch.mockResolvedValueOnce(starting()).mockReturnValueOnce(probe.promise);

    await state().fetchPending();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(apiFetch).toHaveBeenCalledTimes(2);

    let returned = false;
    const waiting = state()
      .ensurePending('owner-1')
      .then(() => {
        returned = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    // An in-flight probe is still an open breaker: a surface must not wait for it.
    expect(returned).toBe(true);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().isLoading).toBe(true);

    probe.resolve(response({ items: [card('fresh')], count: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    await waiting;
    expect(state().items).toEqual([card('fresh')]);
    expect(state().pendingReadAvailable).toBe(true);
    expect(state().isLoading).toBe(false);
  });

  it('does not treat a 503 payload as a successful projection', async () => {
    apiFetch
      .mockResolvedValueOnce(response({ items: [card('fresh')], count: 7, code: 'APPROVAL_HISTORY_PREPARING' }, 503))
      .mockResolvedValueOnce(response({ items: [], count: 0 }));

    await state().fetchPending();

    // The body may look like a projection, but the status is a refusal: keep the old cards/count.
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().pendingReadFailureCode).toBe('APPROVAL_HISTORY_PREPARING');
    expect(state().pendingReadRetryAt).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_100);
    expect(state().items).toEqual([]);
    expect(state().count).toBe(0);
    expect(state().pendingReadAvailable).toBe(true);
  });

  it('keeps the stale projection refused when the expiry probe fails without a 503', async () => {
    apiFetch.mockResolvedValueOnce(starting()).mockRejectedValueOnce(new Error('offline'));

    await state().fetchPending();
    await vi.advanceTimersByTimeAsync(1_100);

    // The failed probe is not a canonical success: the old cards stay stale and undecidable.
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().pendingReadFailureCode).toBe('APPROVAL_HISTORY_PREPARING');
    expect(state().pendingReadRetryAt).not.toBeNull();
    expect(await state().rejectProposal('existing')).toBe(false);
    expect(apiFetch).toHaveBeenCalledTimes(2);

    // It must not turn the failure into an automatic polling loop.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('cancels the one expiry probe on invalidation so no old read lands', async () => {
    apiFetch.mockResolvedValueOnce(starting());

    await state().fetchPending();
    expect(state().pendingReadRetryAt).not.toBeNull();

    state().invalidatePending();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(state().items).toEqual([card('existing')]);
    expect(state().count).toBe(1);
    expect(state().pendingReadAvailable).toBe(false);
    expect(state().pendingReadFailureCode).toBe('APPROVAL_HISTORY_PREPARING');
  });

  it('re-reads canonical state when a probe response races a local change', async () => {
    const probe = deferred<Response>();
    apiFetch
      .mockResolvedValueOnce(starting())
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValueOnce(response({ items: [], count: 0 }));

    await state().fetchPending();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(apiFetch).toHaveBeenCalledTimes(2);

    // A decision that was already in flight before the outage settles during the probe.
    useApprovalHubStore.setState({ items: [], count: 0 });
    probe.resolve(response({ items: [card('existing')], count: 1 }));
    await vi.advanceTimersByTimeAsync(0);

    // The probe's snapshot predates the local change; one trailing canonical read applies instead.
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(state().items).toEqual([]);
    expect(state().count).toBe(0);
    expect(state().pendingReadAvailable).toBe(true);
    expect(state().isLoading).toBe(false);
  });
});
