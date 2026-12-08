import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { memoryOperationsThreadId } from '../../../dist/domains/memory/MemoryOperationsThread.js';
import { withPluginScheduleContext } from '../../../dist/domains/plugin/carrier/plugin-schedule-context.js';
import { createMemoryDeferredPersonDailyPort } from '../../../dist/domains/plugin/host-surface/memory/people/memory-deferred-person-daily.js';
import {
  createDeferredPersonDailyDayAdmission,
  DEFERRED_PERSON_DAILY_CONTRIBUTION_ID,
  deferredPersonDailySlot,
} from '../../../dist/domains/plugin/host-surface/memory/people/memory-deferred-person-daily-clock.js';

const owner = 'daily-owner';
const cat = 'admitted-curator';
const pluginInstanceId = 'person-daily-fixture';
const now = Date.parse('2026-12-08T20:30:00Z');
const localDay = '2026-12-09';
const processingThreadId = memoryOperationsThreadId(owner);
const leaseMs = 30 * 60 * 1000;
const receiptId = (number) => `deferred_person_${number.toString(16).padStart(32, '0')}`;
const first = { receiptId: receiptId(1), claimId: 'exact-claim-1' };
const second = { receiptId: receiptId(2), claimId: 'exact-claim-2' };

function fixture(options = {}) {
  const messageStore = new MessageStore();
  const seen = { list: [], claims: [], releases: [], expires: [], messages: [], bound: [], actors: [], preflight: [] };
  const receipts = new Map(
    Array.from({ length: 9 }, (_, index) => {
      const id = receiptId(index + 1);
      return [id, { receiptId: id, ownerUserId: owner, state: 'deferred' }];
    }),
  );
  const receiptStore = {
    async get(userId, id) {
      return receipts.get(id)?.ownerUserId === userId ? receipts.get(id) : null;
    },
    async listReady(userId, limit, at) {
      seen.list.push({ userId, limit, at });
      return [...receipts.values()];
    },
    async claim(input) {
      seen.claims.push(input);
      const receipt = {
        ...receipts.get(input.receiptId),
        ...input,
        state: 'claimed',
        claimUntil: input.now + input.leaseMs,
      };
      receipts.set(input.receiptId, receipt);
      return { outcome: 'claimed', receipt };
    },
    async release(userId, id, claimId) {
      const receipt = receipts.get(id);
      if (receipt?.ownerUserId !== userId || receipt.claimId !== claimId || receipt.state !== 'claimed') return false;
      seen.releases.push({ id, claimId });
      receipts.set(id, { ...receipt, state: 'deferred' });
      return true;
    },
    async expireClaim(input) {
      seen.expires.push(input);
    },
    async hardForget() {
      assert.fail('unrelated receipt must not be forgotten');
    },
    async bindProcessingMessage(input) {
      seen.bound.push(input);
      if (options.failBindId === input.receiptId) return { outcome: 'conflict' };
      const receipt = receipts.get(input.receiptId);
      receipts.set(input.receiptId, { ...receipt, processingMessageId: input.processingMessageId });
      return { outcome: 'bound', receipt };
    },
  };
  const runDays = new Set();
  const port = createMemoryDeferredPersonDailyPort({
    pluginInstanceId,
    assertActivation() {},
    householdTimeZone: 'Asia/Shanghai',
    ownerUserId: owner,
    messageStore,
    receiptStore,
    now: () => options.actualNow ?? now,
    resolveActor(role, tier, eligible) {
      seen.actors.push({ role, tier, eligible: eligible(cat) });
      return cat;
    },
    isActorEligible: (catId) => catId === cat,
    async ensureSystemThread() {
      return processingThreadId;
    },
    routingDispatchPreflight: {
      async preflight(input) {
        seen.preflight.push(input);
        return {
          v: 1,
          ownerId: owner,
          observedAt: now,
          resolverState: 'ready',
          targets: [
            { targetCatId: cat, disposition: options.blocked ? 'warned' : 'allowed', reasons: [], alternatives: [] },
          ],
        };
      },
    },
    async deliver(input) {
      seen.messages.push(input);
      await options.beforeDeliver?.();
      if (options.rejectDelivery) throw new Error('test queue unavailable');
      if (options.forgeMessageId) return 'noncanonical-message';
      return messageStore.append({
        threadId: input.threadId,
        userId: input.userId,
        from: { kind: 'system', service: 'scheduler' },
        source: { connector: 'scheduler', label: 'scheduler', icon: 'scheduler' },
        content: input.content,
        timestamp: now,
        mentions: [input.targetCatId],
      }).id;
    },
    async claimLocalDay(day) {
      const key = `${day.ownerUserId}|${day.localDay}`;
      if (runDays.has(key)) return false;
      runDays.add(key);
      return true;
    },
  });
  function scope(work, scopeOptions = {}) {
    return withPluginScheduleContext(
      {
        pluginInstanceId,
        contributionId: DEFERRED_PERSON_DAILY_CONTRIBUTION_ID,
        occurrenceId: `cron:${new Date(now).toISOString()}`,
        signal: new AbortController().signal,
        ...scopeOptions,
      },
      work,
    );
  }
  async function begin() {
    assert.deepEqual(await port.scheduleScope(), { ownerUserId: owner, timeZone: 'Asia/Shanghai', now });
    assert.equal(await port.openDailyOccurrence({ localDay }), true);
    assert.equal((await port.listReady({ limit: 8 })).length, 8);
    assert.deepEqual(await port.admitProcessor(), { catId: cat, threadId: processingThreadId });
  }
  return { scope, port, begin, seen, receipts };
}

test('F276 daily clock uses the configured household calendar and a durable atomic Owner-day fence', async () => {
  assert.equal(deferredPersonDailySlot('Asia/Shanghai', now), localDay);
  assert.equal(deferredPersonDailySlot(undefined, now), null);
  assert.equal(deferredPersonDailySlot('not-an-IANA-zone', Date.parse('2026-12-08T04:30:00Z')), '2026-12-08');
  assert.equal(deferredPersonDailySlot('Asia/Shanghai', now + 60_000), null);
  assert.equal(deferredPersonDailySlot('America/Los_Angeles', Date.parse('2026-06-01T11:30:00Z')), '2026-06-01');

  const keys = new Set();
  const day = { ownerUserId: owner, localDay, windowStartMs: now, occurrenceId: 'slot-one' };
  const fakeRedis = {
    async set(key, _run, unit, ttl, mode) {
      assert.equal(unit, 'PX');
      assert.ok(ttl > 2 * 24 * 60 * 60 * 1000);
      assert.equal(mode, 'NX');
      if (keys.has(key)) return null;
      keys.add(key);
      return 'OK';
    },
  };
  const claim = createDeferredPersonDailyDayAdmission(fakeRedis, {
    alreadyRan: ({ windowStartMs }) => windowStartMs < now,
  });
  assert.equal(await claim({ ...day, windowStartMs: now - 1 }), false);
  assert.equal(keys.size, 0);
  assert.equal(await claim(day), true);
  const restarted = createDeferredPersonDailyDayAdmission(fakeRedis);
  assert.equal(await restarted({ ...day, occurrenceId: 'same-day-after-restart' }), false);
  assert.equal(await restarted({ ...day, ownerUserId: 'different-owner' }), true);
});

test('F276 daily enforces declared scope, actual actor/routing, eight ready and an exact delivery and lease', async () => {
  const f = fixture();
  const expired = receiptId(8);
  f.receipts.set(expired, {
    ...f.receipts.get(expired),
    state: 'claimed',
    claimId: 'stale-exact',
    claimUntil: now - 1,
  });
  await assert.rejects(f.port.scheduleScope(), /access_denied/);
  await assert.rejects(
    f.scope(() => f.port.scheduleScope(), { contributionId: 'summary-compact' }),
    /access_denied/,
  );
  await f.scope(async () => {
    assert.equal(await f.port.openDailyOccurrence({ localDay: '2026-12-08' }), false);
    await f.begin();
    await assert.rejects(f.port.listReady({ limit: 9 }));
    await f.port.expireClaim({ receiptId: expired, claimId: 'different-claim' });
    await f.port.expireClaim({ receiptId: expired, claimId: 'stale-exact' });
    assert.equal(f.seen.expires.length, 1);
    assert.equal(await f.port.readReceipt({ receiptId: receiptId(9) }), null);
    assert.equal(await f.port.claimReceipt({ receiptId: receiptId(9), claimId: 'unlisted', leaseMs }), null);
    const claim = await f.port.claimReceipt({ ...first, leaseMs });
    assert.equal(claim.claimUntil, now + leaseMs);
    await f.port.claimReceipt({ ...second, leaseMs });
    const batch = { claims: [first, second], content: 'Exact renderer output' };
    const message = await f.port.deliver(batch);
    assert.deepEqual(await f.port.deliver(batch), message);
    assert.equal(await f.port.bindProcessingMessage({ ...first, ...message }), true);
    assert.equal(await f.port.bindProcessingMessage({ ...second, messageId: 'other-message' }), false);
    assert.equal(await f.port.bindProcessingMessage({ ...second, ...message }), true);
    await f.port.releaseClaim(first);
    assert.deepEqual(f.seen.releases, []);
  });
  await f.scope(async () => assert.equal(await f.port.openDailyOccurrence({ localDay }), false));
  assert.deepEqual(f.seen.actors, [{ role: 'memory-curator', tier: 'cheap', eligible: true }]);
  assert.deepEqual(f.seen.preflight[0].targetCatIds, [cat]);
  assert.equal(f.seen.list[0].limit, 8);
  assert.equal(f.seen.messages.length, 1);
  assert.deepEqual(f.seen.messages[0], {
    threadId: processingThreadId,
    userId: owner,
    targetCatId: cat,
    sourceCategory: 'scheduled',
    content: 'Exact renderer output',
    idempotencyKey: 'deferred-person-memory:exact-claim-1,exact-claim-2',
  });
  assert.ok(f.seen.bound.every((item) => item.processingMessageId === f.seen.bound[0].processingMessageId));
});

test('F276 daily parks blocked routing and releases the same claims after queue or binding failures', async (t) => {
  await t.test('routing warned', async () => {
    const f = fixture({ blocked: true });
    await f.scope(async () => {
      assert.equal(await f.port.openDailyOccurrence({ localDay }), true);
      await f.port.listReady({ limit: 8 });
      assert.equal(await f.port.admitProcessor(), null);
      assert.equal(await f.port.claimReceipt({ ...first, leaseMs }), null);
    });
    assert.deepEqual(f.seen.claims, []);
    assert.deepEqual(f.seen.messages, []);
  });

  for (const errorCase of [
    { rejectDelivery: true, reason: /queue unavailable/ },
    { forgeMessageId: true, reason: /delivery_unconfirmed/ },
    { failBindId: second.receiptId, reason: /receipt_binding_failed/ },
  ]) {
    await t.test(String(errorCase.reason), async () => {
      const f = fixture(errorCase);
      await f.scope(async () => {
        await f.begin();
        await f.port.claimReceipt({ ...first, leaseMs });
        await f.port.claimReceipt({ ...second, leaseMs });
        await assert.rejects(f.port.deliver({ claims: [first, second], content: 'One batch' }), errorCase.reason);
        await f.port.releaseClaim({ ...first, claimId: 'wrong-claim' });
        assert.deepEqual(f.seen.releases, []);
        await Promise.all([f.port.releaseClaim(first), f.port.releaseClaim(second)]);
      });
      assert.deepEqual(f.seen.releases.map(({ claimId }) => claimId).sort(), ['exact-claim-1', 'exact-claim-2']);
    });
  }
});

test('F276 daily finalizes an already admitted envelope across Stop and releases unsent claims', async () => {
  const controller = new AbortController();
  let enter, finish;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  const finishDelivery = new Promise((resolve) => {
    finish = resolve;
  });
  const f = fixture({
    async beforeDeliver() {
      enter();
      await finishDelivery;
    },
  });
  const pending = f.scope(
    async () => {
      await f.begin();
      await f.port.claimReceipt({ ...first, leaseMs });
      await f.port.claimReceipt({ ...second, leaseMs });
      return f.port.deliver({ claims: [first], content: 'Admitted envelope' });
    },
    { signal: controller.signal },
  );
  await entered;
  controller.abort(new Error('Owner stopped the scheduler action'));
  finish();
  const { messageId } = await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.receipts.get(first.receiptId).processingMessageId, messageId);
  assert.deepEqual(f.seen.releases, [{ id: second.receiptId, claimId: second.claimId }]);
});

test('F276 daily uses the scheduler-assigned member and the canonical slot after the wall minute', async () => {
  const f = fixture({ actualNow: now + 65_000 });
  await f.scope(
    async () => {
      assert.deepEqual(await f.port.scheduleScope(), {
        ownerUserId: owner,
        timeZone: 'Asia/Shanghai',
        now: now + 65_000,
        scheduledAt: now,
      });
      assert.equal(await f.port.openDailyOccurrence({ localDay }), true);
      await f.port.listReady({ limit: 8 });
      assert.deepEqual(await f.port.admitProcessor(), { catId: cat, threadId: processingThreadId });
      assert.equal((await f.port.claimReceipt({ ...first, leaseMs })).claimUntil, now + 65_000 + leaseMs);
      await f.port.releaseClaim(first);
    },
    { assignedCatId: cat, scheduledAt: new Date(now).toISOString(), occurrenceId: 'slot-separate-from-request-id' },
  );
  assert.deepEqual(f.seen.actors, []);
});
