import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MemoryApprovalReadInput } from '@clowder-ai/plugin-memory-contract/proposals';
import {
  ApprovalProducerRegistry,
  bindLegacyApprovalProducer,
} from '../../src/domains/approval-hub/ApprovalProducerRegistry.js';
import { createMemoryApprovalAdapter } from '../../src/domains/approval-hub/adapters/memory-approval-adapter.js';
import type { PluginInvocationOutcome } from '../../src/domains/plugin/carrier/host-invocation.js';
import type { PluginCallContext } from '../../src/domains/plugin/carrier/plugin-call-context.js';
import { F246NeedsMeProducerAdapter } from '../../src/domains/growing/NeedsMeProducerAdapter.js';

const owner = 'owner-a';

function pendingRecord(featureId: MemoryApprovalReadInput['featureId'] = 'F260') {
  return {
    proposalId: 'proposal-1',
    sourceFeatureId: featureId,
    requesterCatId: 'codex',
    ownerUserId: owner,
    summary: 'Entity proposal',
    detail: { entityId: 'concept:one' },
    navigation: {
      state: 'anchored' as const,
      originRef: { kind: 'message' as const, threadId: 'thread-1', messageId: 'origin-1' },
      approvalCardRef: { threadId: 'thread-1', messageId: 'card-1' },
    },
    createdAt: 100,
    status: 'pending' as const,
    inlineApprovable: true,
  };
}

function nonMemoryPending() {
  return {
    proposalId: 'f128-proposal-1',
    sourceFeatureId: 'F128' as const,
    requesterCatId: 'codex',
    ownerUserId: owner,
    summary: 'Non-Memory proposal',
    detail: {},
    navigation: { state: 'legacy_unanchored' as const },
    createdAt: 100,
    status: 'pending' as const,
    inlineApprovable: true,
  };
}

function provider(
  outcome: PluginInvocationOutcome | (() => Promise<PluginInvocationOutcome>),
  ready = true,
  extra: { canReadApprovals?: () => boolean } = {},
) {
  const calls: Array<{ request: unknown; caller: PluginCallContext }> = [];
  return {
    calls,
    isReady: () => ready,
    ...extra,
    async attempt(request: unknown, caller: PluginCallContext): Promise<PluginInvocationOutcome> {
      calls.push({ request, caller });
      return typeof outcome === 'function' ? outcome() : outcome;
    },
  };
}

async function rejectsWith(
  run: () => Promise<unknown>,
  code: 'APPROVAL_HISTORY_PREPARING' | 'APPROVAL_HISTORY_UNAVAILABLE',
) {
  await assert.rejects(run, (error: unknown) => {
    assert.equal((error as { statusCode?: number }).statusCode, 503);
    assert.equal((error as { code?: string }).code, code);
    assert.equal((error as { retryable?: boolean }).retryable, code === 'APPROVAL_HISTORY_PREPARING');
    return true;
  });
}

test('owner approval reads carry the authenticated owner without private owner access', async () => {
  const fake = provider({ status: 'returned', value: { records: [pendingRecord()] } });
  const adapter = createMemoryApprovalAdapter('F260', fake);

  assert.equal((await adapter.listPending(owner)).length, 1);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0]?.request, {
    operation: 'approvals.read',
    input: { kind: 'pending', featureId: 'F260' },
  });
  assert.equal(fake.calls[0]?.caller.userId, owner);
  assert.equal(fake.calls[0]?.caller.catId, 'user');
  // Owner identity authorizes approvals.read. The adapter must not claim private-file access
  // or a stricter provenance that the Hub route never granted.
  assert.equal(fake.calls[0]?.caller.memoryPrivateOwnerAccess, undefined);
  assert.equal(fake.calls[0]?.caller.ownerAuthProvenance, undefined);
});

test('a not-yet-ready provider stays retryably unavailable instead of reporting an empty pending list', async () => {
  const fake = provider({ status: 'failed', effect: 'unknown', error: new Error('must not be called') }, false);
  const adapter = createMemoryApprovalAdapter('F260', fake);

  await rejectsWith(() => adapter.listPending(owner), 'APPROVAL_HISTORY_PREPARING');
  await rejectsWith(() => adapter.listSettled(owner), 'APPROVAL_HISTORY_PREPARING');
  await rejectsWith(() => adapter.listSettledPage(owner, { limit: 30 }), 'APPROVAL_HISTORY_PREPARING');
  await rejectsWith(() => adapter.readDecision(owner, 'proposal-1'), 'APPROVAL_HISTORY_PREPARING');
  assert.equal(fake.calls.length, 0, 'a not-ready provider must not be dialed');
});

test('a Host fence refusal is retryable, while a dispatcher failure is terminal', async () => {
  const notStarted = createMemoryApprovalAdapter(
    'F260',
    provider({ status: 'failed', effect: 'not_started', error: new Error('activation changed') }),
  );
  const unknown = createMemoryApprovalAdapter(
    'F260',
    provider({ status: 'failed', effect: 'unknown', error: new Error('dispatcher entered') }),
  );

  await rejectsWith(() => notStarted.listPending(owner), 'APPROVAL_HISTORY_PREPARING');
  await rejectsWith(() => unknown.listPending(owner), 'APPROVAL_HISTORY_UNAVAILABLE');
});

test('an admitted package that never advertised approvals.read is unavailable without a dispatch', async () => {
  const fake = provider({ status: 'returned', value: { records: [] } }, true, { canReadApprovals: () => false });
  const adapter = createMemoryApprovalAdapter('F260', fake);

  await rejectsWith(() => adapter.listPending(owner), 'APPROVAL_HISTORY_UNAVAILABLE');
  assert.equal(fake.calls.length, 0);
});

test('plugin source failures keep their safe code and never leak plugin text', async () => {
  for (const code of ['APPROVAL_HISTORY_PREPARING', 'APPROVAL_HISTORY_UNAVAILABLE'] as const) {
    const adapter = createMemoryApprovalAdapter(
      'F260',
      provider({ status: 'returned', value: { status: 503, code, error: 'private detail must not escape' } }),
    );
    await assert.rejects(
      () => adapter.listPending(owner),
      (error: unknown) => {
        assert.equal((error as { statusCode?: number }).statusCode, 503);
        assert.equal((error as { code?: string }).code, code);
        assert.ok(!String((error as Error).message).includes('private detail'));
        return true;
      },
    );
  }
});

test('a malformed projection fails closed as unavailable, never as an empty page', async () => {
  const adapter = createMemoryApprovalAdapter(
    'F260',
    provider({ status: 'returned', value: { records: [{ proposalId: 'not-schema-valid' }] } }),
  );

  await rejectsWith(() => adapter.listPending(owner), 'APPROVAL_HISTORY_UNAVAILABLE');
});

test('a genuinely closed decision is still returned when the provider answered', async () => {
  const adapter = createMemoryApprovalAdapter('F260', provider({ status: 'returned', value: { state: 'closed' } }));

  assert.deepEqual(await adapter.readDecision(owner, 'proposal-1'), { state: 'closed' });
});

test('a definitively disabled Memory leaves the union without hiding other producers or faking a decision', async () => {
  const memory = provider({ status: 'failed', effect: 'unknown', error: new Error('must not be dialed') }, false);
  let probes = 0;
  const memoryAdapter = createMemoryApprovalAdapter('F260', memory, () => {
    probes += 1;
    return true;
  });
  const registry = new ApprovalProducerRegistry({
    F128: bindLegacyApprovalProducer({
      featureId: 'F128',
      listPending: () => [nonMemoryPending()],
      listSettled: () => [],
    }),
    F260: bindLegacyApprovalProducer(memoryAdapter),
  });

  assert.deepEqual(
    (await registry.listPending(owner)).map(({ sourceFeatureId }) => sourceFeatureId),
    ['F128'],
    'an absent Memory producer must not remove another producer pending item',
  );
  assert.deepEqual(await memoryAdapter.listSettled(owner, { limit: 10 }), []);
  assert.deepEqual(await memoryAdapter.listSettledPage(owner, { limit: 10 }), {
    records: [],
    frontier: null,
    hasMore: false,
  });
  // A disabled producer has no trustworthy decision answer. Reporting `closed` would drop the
  // owner's pending receipt instead of retrying it when Memory returns.
  await rejectsWith(() => memoryAdapter.readDecision(owner, 'proposal-1'), 'APPROVAL_HISTORY_PREPARING');
  assert.equal(memory.calls.length, 0, 'an absent provider must not be dialed');
  assert.equal(probes, 3, 'each list read asks the Host once; the decision read never probes');
});

test('an uncertain absence probe and a real dispatch failure still fail closed', async () => {
  const notReady = provider({ status: 'failed', effect: 'unknown', error: new Error('must not be dialed') }, false);
  const uncertain = createMemoryApprovalAdapter('F260', notReady, () => false);
  await rejectsWith(() => uncertain.listPending(owner), 'APPROVAL_HISTORY_PREPARING');

  const failedProbe = createMemoryApprovalAdapter('F260', notReady, () => {
    throw new Error('inventory read failed');
  });
  await rejectsWith(() => failedProbe.listPending(owner), 'APPROVAL_HISTORY_PREPARING');
  assert.equal(notReady.calls.length, 0, 'neither not-ready path may dial the provider');

  const failing = provider({ status: 'failed', effect: 'unknown', error: new Error('dispatcher entered') }, true);
  const readyButFailing = createMemoryApprovalAdapter('F260', failing, () => true);
  await rejectsWith(() => readyButFailing.listPending(owner), 'APPROVAL_HISTORY_UNAVAILABLE');
  assert.equal(failing.calls.length, 1, 'a ready provider is dialed and its real failure is surfaced');
});

test('the five Memory producers coalesce concurrent absence probes onto one Host read', async () => {
  const memory = provider({ status: 'failed', effect: 'unknown', error: new Error('must not be dialed') }, false);
  let probes = 0;
  const probe = async () => {
    probes += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return true;
  };
  const featureIds = ['F221', 'F231', 'F260', 'F276', 'F321'] as const;
  const adapters = featureIds.map((featureId) => createMemoryApprovalAdapter(featureId, memory, probe));

  assert.deepEqual(await Promise.all(adapters.map((adapter) => adapter.listPending(owner))), [[], [], [], [], []]);
  assert.equal(probes, 1);
  assert.equal(memory.calls.length, 0);
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('simultaneous inbox and needs-me projections share one pending read per memory producer and owner', async () => {
  const calls: string[] = [];
  const registry = new ApprovalProducerRegistry(
    Object.fromEntries(
      (['F231', 'F260', 'F221', 'F321', 'F276'] as const).map((id) => [
        id,
        bindLegacyApprovalProducer(
          createMemoryApprovalAdapter(id, {
            isReady: () => true,
            async attempt(_request, caller) {
              calls.push(`${caller.userId}:${id}`);
              return { status: 'returned', value: { records: [] } };
            },
          }),
        ),
      ]),
    ),
  );
  const needsMe = new F246NeedsMeProducerAdapter(registry);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => {
      const user = i === 7 ? 'second-owner' : 'owner';
      return Promise.all([registry.listPending(user), needsMe.listCurrentReceipts(user)]);
    }),
  );
  assert.equal(calls.length, 10);
  assert.equal(new Set(calls).size, 10);
});

test('reads arriving after dispatch join a fresh batch and observe a decision made during the first read', async () => {
  const started = gate();
  const release = gate();
  let decided = false;
  let calls = 0;
  const adapter = createMemoryApprovalAdapter('F221', {
    isReady: () => true,
    async attempt(_request, caller) {
      calls++;
      const records = decided
        ? []
        : [
            {
              proposalId: 'first',
              sourceFeatureId: 'F221',
              ownerUserId: caller.userId,
              requesterCatId: 'requester',
              createdAt: 1,
              status: 'pending',
              inlineApprovable: false,
              summary: 'pending',
              detail: {},
              navigation: { state: 'legacy_unanchored' },
            },
          ];
      started.resolve();
      await release.promise;
      return { status: 'returned', value: { records } };
    },
  });
  const before = adapter.listPending('owner');
  await started.promise;
  decided = true;
  const after = [adapter.listPending('owner'), adapter.listPending('owner')];
  await Promise.resolve();
  assert.equal(calls, 1);
  release.resolve();
  assert.equal((await before).length, 1);
  assert.deepEqual(await Promise.all(after), [[], []]);
  assert.equal(calls, 2);
  assert.deepEqual(await adapter.listPending('owner'), []);
  assert.equal(calls, 3);
});

test('a failed batch rejects all its callers and a queued read retries independently', async () => {
  const started = gate();
  const release = gate();
  let calls = 0;
  const adapter = createMemoryApprovalAdapter('F231', {
    isReady: () => true,
    async attempt() {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return { status: 'failed', effect: 'unknown', error: new Error('unavailable') };
      }
      return { status: 'returned', value: { records: [] } };
    },
  });
  const first = Promise.allSettled([adapter.listPending('owner'), adapter.listPending('owner')]);
  await started.promise;
  const next = adapter.listPending('owner');
  release.resolve();
  for (const outcome of await first) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.statusCode, 503);
    assert.equal(outcome.reason.code, 'APPROVAL_HISTORY_UNAVAILABLE');
  }
  assert.deepEqual(await next, []);
  assert.equal(calls, 2);
});
