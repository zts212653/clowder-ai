import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InvocationQueue } from '../../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { PersistedQueueDelivery } from '../../../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { scheduleTask } from '../../../dist/domains/plugin/declared/declared-schedule-task.js';
import {
  admitDeclaredManagedMemberSchedules,
  createRoutedManagedMemberDelivery,
} from '../../../dist/domains/plugin/host-surface/conversation/declared-managed-member-schedules.js';
import {
  ensureOwnerSystemThread,
  ownerSystemThreadId,
} from '../../../dist/domains/plugin/host-surface/conversation/owner-system-thread.js';
import { createPluginManagedThreads } from '../../../dist/domains/plugin/host-surface/conversation/plugin-managed-threads.js';
import { createActorResolver } from '../../../dist/infrastructure/scheduler/ActorResolver.js';
import { createDeliverFn } from '../../../dist/infrastructure/scheduler/delivery.js';

test('declared managed-member grant atomically queues the selected target and returns its durable late ACK', async () => {
  const pluginInstanceId = 'fixture-member-delivery-instance';
  const ownerUserId = 'fixture-member-owner';
  const targetCatId = 'opus';
  const actorResolver = createActorResolver(
    () => ({
      opus: { family: 'claude', roles: ['architect'], lead: false, available: true },
      scarce: { family: 'codex', roles: ['memory-spike'], lead: false, available: true },
    }),
    { isScarce: (id) => id === 'scarce' },
  );
  const known = 'fixture-declared-job';
  const action = 'fixture.deliver';
  const channel = 'operations';
  const contribution = {
    type: 'schedule',
    id: known,
    action: { method: action },
    schedule: { kind: 'interval', everyMs: 60_000 },
    policy: { overlap: 'skip', timeoutMs: 1000, managedMemberDelivery: { channel } },
  };
  const threadId = ownerSystemThreadId(ownerUserId, 'memory_ops');
  const threads = new ThreadStore();
  const messages = new MessageStore();
  const queue = new InvocationQueue();
  const activation = new AbortController();
  const cancelOnAdmission = new AbortController();
  let routed = true;
  let actorPicks = 0;
  let wakeCount = 0;
  const delivery = new PersistedQueueDelivery({
    messages,
    queue,
    progress: async () => {
      wakeCount++;
      cancelOnAdmission.abort();
      return 'started';
    },
  });
  const deliver = createDeliverFn({
    messageStore: messages,
    persistedQueueDelivery: delivery,
    socketManager: { broadcastToRoom() {}, emitToUser() {} },
  });
  const policy = createRoutedManagedMemberDelivery({
    channel,
    idempotencyNamespace: 'deferred-person-memory:',
    select: (eligible) => {
      actorPicks++;
      return actorResolver('memory-curator', 'cheap', eligible);
    },
    eligible: (catId) => catId === targetCatId,
    admitRoute: async () => routed,
  });
  const pkg = {
    pluginId: 'fixture.managed-member',
    provenance: { kind: 'catalog', catalogId: 'fixture.managed-member', packageName: 'fixture-delivery' },
    packageState: 'installed',
    manifest: { runtime: { transport: 'builtin' }, contributions: [contribution] },
  };
  const grants = new Map([[pkg.pluginId, { packageName: 'fixture-delivery', channels: new Map([[channel, policy]]) }]]);
  const authorized = admitDeclaredManagedMemberSchedules(pkg, grants);
  assert.deepEqual([...authorized.schedules], [[known, action]]);
  for (const denied of [
    { ...pkg, provenance: { kind: 'local-archive', packageName: 'fixture-delivery' } },
    { ...pkg, provenance: { ...pkg.provenance, catalogId: 'another-plugin' } },
    { ...pkg, provenance: { ...pkg.provenance, packageName: 'another-package' } },
    { ...pkg, packageState: 'verified' },
    {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        contributions: [
          {
            ...contribution,
            policy: { overlap: 'skip', timeoutMs: 1000 },
            action: { method: action, params: { managedMemberDelivery: { channel } } },
          },
        ],
      },
    },
    {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        contributions: [
          {
            ...contribution,
            policy: { ...contribution.policy, managedMemberDelivery: { channel: 'not-approved' } },
          },
        ],
      },
    },
  ]) {
    assert.equal(admitDeclaredManagedMemberSchedules(denied, grants).scheduledMembers.size, 0);
  }
  const host = createPluginManagedThreads({
    pluginInstanceId,
    ownerUserId,
    assertCurrent: async () => activation.signal.throwIfAborted(),
    profile: {
      channels: new Map([
        [
          channel,
          {
            threadId,
            ensure: async () => {
              await ensureOwnerSystemThread(threads, ownerUserId, 'memory_ops', 'Operations');
            },
          },
        ],
      ]),
      ...authorized,
    },
  });
  const actorRequest = { channel };
  const key = 'deferred-person-memory:' + Array.from({ length: 8 }, (_, i) => String(i).repeat(36)).join(',');
  await assert.rejects(host.prepareScheduledMemberDelivery(actorRequest), /registered declared schedule/);
  const binding = { instance: { pluginInstanceId }, packageRecord: pkg };
  const wrongMethod = scheduleTask(
    binding,
    { ...contribution, action: { method: 'fixture.other' } },
    async () => assert.rejects(host.prepareScheduledMemberDelivery(actorRequest), /registered declared schedule/),
    activation.signal,
  );
  await wrongMethod.run.execute({}, known, { occurrenceId: 'wrong-method', signal: activation.signal, deliver });
  let oldGrant;
  let accepted;
  const task = scheduleTask(
    binding,
    contribution,
    async (_instance, _method, input) => {
      await assert.rejects(
        host.publishScheduledNotice({ channel, content: 'ungranted', idempotencyKey: 'x' }),
        /admitted schedule delivery/,
      );
      const recorded = await Promise.all([
        host.prepareScheduledMemberDelivery(actorRequest),
        host.prepareScheduledMemberDelivery(actorRequest),
      ]);
      assert.deepEqual(recorded[0], recorded[1], 'shared occurrence owns one selected member');
      assert.equal(recorded[0].targetCatId, targetCatId);
      assert.equal(Object.isFrozen(recorded[0]), true);
      assert.equal(recorded[0].threadId, threadId);
      const { grantId } = recorded[0];
      if (oldGrant)
        await assert.rejects(
          host.deliverScheduledMember({ grantId: oldGrant, content: 'x', idempotencyKey: key }),
          /grant is unavailable/,
        );
      const request = { grantId, content: 'Worker-owned deferred batch', idempotencyKey: key };
      if (input === 'deny') {
        oldGrant = grantId;
        routed = false;
        await assert.rejects(host.deliverScheduledMember(request), /admission is no longer current/);
        assert.equal(queue.list(threadId, ownerUserId).length, 0);
        return;
      }
      await assert.rejects(
        host.deliverScheduledMember({ ...request, idempotencyKey: 'other-producer:id' }),
        /grant is unavailable/,
      );
      await assert.rejects(host.deliverScheduledMember({ ...request, targetCatId: 'other' }));
      const [first, second] = await Promise.all([
        host.deliverScheduledMember(request),
        host.deliverScheduledMember(request),
      ]);
      assert.deepEqual(first, second);
      assert.equal(cancelOnAdmission.signal.aborted, true);
      accepted = first;
      await assert.rejects(host.deliverScheduledMember({ ...request, content: 'different batch' }), /different input/);
    },
    activation.signal,
  );
  await task.run.execute('deny', known, { occurrenceId: 'truth-first', signal: activation.signal, deliver });
  routed = true;
  await task.run.execute('deliver', known, { occurrenceId: 'truth-second', signal: cancelOnAdmission.signal, deliver });
  const entries = queue.list(threadId, ownerUserId);
  assert.equal(entries.length, 1);
  assert.equal(actorPicks, 2);
  assert.equal(wakeCount, 1);
  assert.equal(entries[0].payload.messageId, accepted.messageId);
  assert.deepEqual(entries[0].targets, [targetCatId]);
  const message = await messages.getById(accepted.messageId);
  assert.equal(message.userId, ownerUserId);
  assert.equal(message.threadId, threadId);
  assert.equal(message.content, 'Worker-owned deferred batch');
});

test('managed selection fails when member execution becomes ineligible during route admission', async () => {
  let eligible = true;
  const policy = createRoutedManagedMemberDelivery({
    channel: 'operations',
    idempotencyNamespace: 'fixture:',
    select: (check) => (check('member') ? 'member' : null),
    eligible: () => eligible,
    async admitRoute() {
      eligible = false;
      return true;
    },
  });
  assert.equal(policy.selectMember(), 'member');
  assert.equal(await policy.admitMember('member'), false);
  assert.equal(policy.selectMember(), null);
});
test('catalog authorization only grants the runtime effects declared for an installed occurrence', () => {
  const origin = { kind: 'catalog', catalogId: 'fixture.background', packageName: 'fixture-background' };
  const scheduled = {
    type: 'schedule',
    id: 'fixture-rename-safe',
    action: { method: 'fixture.job' },
    policy: { runtimeEffects: ['memberRuns', 'managedThreads', 'documentEncoder'] },
  };
  const pkg = {
    pluginId: origin.catalogId,
    packageState: 'installed',
    provenance: origin,
    manifest: { runtime: { transport: 'builtin' }, contributions: [scheduled] },
  };
  const grants = new Map([
    [
      origin.catalogId,
      {
        packageName: origin.packageName,
        channels: new Map(),
        effects: new Set(['memberRuns', 'managedThreads']),
      },
    ],
  ]);
  const admitted = admitDeclaredManagedMemberSchedules(pkg, grants);
  assert.deepEqual([...admitted.memberRuns], [[scheduled.id, scheduled.action.method]]);
  assert.deepEqual([...admitted.schedules], [[scheduled.id, scheduled.action.method]]);
  assert.equal(admitted.documentEncoder.size, 0);
  assert.equal(admitted.scheduledMembers.size, 0);
  const untrusted = admitDeclaredManagedMemberSchedules(
    {
      ...pkg,
      provenance: { ...origin, packageName: 'unapproved-package' },
    },
    grants,
  );
  assert.equal(untrusted.memberRuns.size + untrusted.schedules.size + untrusted.documentEncoder.size, 0);
});

test('requested member delivery exposes only occurrence candidates and rechecks a withdrawn quota grant', async () => {
  const pluginInstanceId = 'fixture-requests-member';
  const ownerUserId = 'fixture-owner';
  const channel = 'operations';
  const action = 'fixture.requested-delivery';
  const id = 'fixture-declared-request';
  const activation = new AbortController();
  const roster = [
    { catId: 'chosen', roles: ['assistant'], lead: false, scarce: false },
    { catId: 'other', roles: ['architect'], lead: true, scarce: false },
    { catId: 'scarce', roles: ['assistant'], lead: false, scarce: true },
    { catId: 'unavailable', roles: ['assistant'], lead: false, scarce: false },
  ];
  const policy = createRoutedManagedMemberDelivery({
    channel,
    idempotencyNamespace: 'requested:',
    select: () => 'other',
    candidates: () => roster,
    eligible: (catId) => catId !== 'unavailable',
    async admitRoute() {
      return true;
    },
  });
  const host = createPluginManagedThreads({
    pluginInstanceId,
    ownerUserId,
    assertCurrent: async () => activation.signal.throwIfAborted(),
    profile: {
      schedules: new Map([[id, action]]),
      scheduledMembers: new Map([[id, policy]]),
      channels: new Map([[channel, { threadId: 'operations-thread', async ensure() {} }]]),
    },
  });
  const contribution = {
    id,
    action: { method: action },
    schedule: { kind: 'interval', everyMs: 60000 },
    policy: { overlap: 'skip', timeoutMs: 1000 },
  };
  const delivered = [];
  const run = async (name, handler, method = action) => {
    const task = scheduleTask(
      { instance: { pluginInstanceId }, packageRecord: { pluginId: 'fixture.requested-member' } },
      { ...contribution, action: { method } },
      handler,
      activation.signal,
    );
    await task.run.execute({}, id, {
      occurrenceId: name,
      signal: activation.signal,
      async deliver(input) {
        delivered.push(input);
        return 'durable-message';
      },
    });
  };
  const request = { channel, targetCatId: 'chosen' };
  await assert.rejects(host.listScheduledMemberCandidates({ channel }), /registered declared schedule/);
  await assert.rejects(host.prepareScheduledMemberDelivery(request), /registered declared schedule/);
  await run(
    'wrong-method',
    async () => {
      await assert.rejects(host.listScheduledMemberCandidates({ channel }), /registered declared schedule/);
    },
    'fixture.other',
  );
  for (const targetCatId of ['scarce', 'foreign', 'unavailable']) {
    await run(targetCatId, async () => {
      assert.equal(await host.prepareScheduledMemberDelivery({ channel, targetCatId }), null);
    });
  }
  await run('qualified', async () => {
    assert.deepEqual(await host.listScheduledMemberCandidates({ channel }), roster.slice(0, 3));
    await assert.rejects(host.listScheduledMemberCandidates({ channel: 'elsewhere' }), /registered declared schedule/);
    const grant = await host.prepareScheduledMemberDelivery(request);
    assert.equal(grant.targetCatId, 'chosen');
    assert.deepEqual(await host.prepareScheduledMemberDelivery(request), grant);
    await assert.rejects(host.prepareScheduledMemberDelivery({ channel, targetCatId: 'other' }), /already selected/);
    assert.deepEqual(
      await host.deliverScheduledMember({
        grantId: grant.grantId,
        content: 'scheduled content',
        idempotencyKey: 'requested:receipt',
      }),
      { messageId: 'durable-message' },
    );
  });
  await run('quota-withdrawn', async () => {
    const grant = await host.prepareScheduledMemberDelivery(request);
    roster[0].scarce = true;
    await assert.rejects(
      host.deliverScheduledMember({
        grantId: grant.grantId,
        content: 'scheduled content',
        idempotencyKey: 'requested:withdrawn',
      }),
      /admission is no longer current/,
    );
  });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetCatId, 'chosen');
  assert.equal(delivered[0].userId, ownerUserId);
  assert.equal(delivered[0].threadId, 'operations-thread');
});
