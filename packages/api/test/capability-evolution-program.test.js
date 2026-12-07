import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it, test } from 'node:test';
import Fastify from 'fastify';
import { EvolutionProgramPreparationService } from '../dist/infrastructure/capability-evolution/program-preparation-service.js';
import { createEvolutionProgramOriginResolver } from '../dist/infrastructure/capability-evolution/read-model/program-origin.js';
import { capabilityEvolutionProgramRoutes } from '../dist/routes/capability-evolution-program-routes.js';
import { EvolutionProgramService, MemoryEventLog } from './capability-evolution-evaluation.helper.mjs';
import {
  assertRedisIsolationOrThrow,
  cleanupClientKeyspace,
  redisIsolationSkipReason,
} from './helpers/redis-test-helpers.js';

describe('program-adversarial', () => {
  const REDIS_URL = process.env.REDIS_URL;
  const TEST_KEY_PREFIX = 'f311-program-adversarial-test:';

  describe('F311 Evolution Program adversarial persistence', { skip: redisIsolationSkipReason(REDIS_URL) }, () => {
    let EvolutionProgramService;
    let EvolutionProgramKeys;
    let RedisEvolutionProgramEventLog;
    let projectEvolutionProgram;
    let redis;
    let eventLog;
    let service;
    let tick;

    before(async () => {
      assertRedisIsolationOrThrow(REDIS_URL, 'F311EvolutionProgramAdversarial');
      ({ EvolutionProgramKeys, RedisEvolutionProgramEventLog } = await import(
        '../dist/infrastructure/capability-evolution/program-event-log.js'
      ));
      ({ EvolutionProgramService } = await import('../dist/infrastructure/capability-evolution/program-service.js'));
      ({ projectEvolutionProgram } = await import(
        '../dist/infrastructure/capability-evolution/read-model/program-projection.js'
      ));
      const { createRedisClient } = await import('@cat-cafe/shared/utils');
      redis = createRedisClient({ url: REDIS_URL, keyPrefix: TEST_KEY_PREFIX });
      await redis.ping();
    });

    after(async () => {
      if (!redis) return;
      await cleanupClientKeyspace(redis);
      await redis.quit();
    });

    beforeEach(async () => {
      await cleanupClientKeyspace(redis);
      tick = 0;
      eventLog = new RedisEvolutionProgramEventLog(redis);
      service = new EvolutionProgramService({
        eventLog,
        now: () => new Date(Date.parse('2026-08-31T21:00:00.000Z') + tick++ * 1_000).toISOString(),
      });
    });

    async function createProgram() {
      return service.create({
        workspaceId: 'user:operator',
        targetRef: { ownerFeatureId: 'F202', ownerStateRef: 'skill:video-forge', version: 'v1' },
        clientMessageId: 'message-create-adversarial',
        actorRef: 'cat:codex-sol',
        originRef: 'thread:thread-f311:message:message-create-adversarial',
      });
    }

    it('checks exact duplicate identities before stale sequence conflicts', async () => {
      const first = await createProgram();
      const retry = await createProgram();

      assert.equal(first.outcome, 'appended');
      assert.equal(retry.outcome, 'duplicate');
      assert.deepEqual(retry.projection, first.projection);
    });

    it('rejects identity collisions with different content', async () => {
      await createProgram();
      await assert.rejects(
        () =>
          service.create({
            workspaceId: 'user:operator',
            targetRef: { ownerFeatureId: 'F208', ownerStateRef: 'dossier:codex-sol' },
            clientMessageId: 'message-create-adversarial',
            actorRef: 'cat:codex-sol',
            originRef: 'thread:thread-f311:message:message-create-adversarial',
          }),
        (error) => error?.code === 'idempotency_collision',
      );
    });

    it('lets exactly one concurrent expected-sequence command win', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      const expectedSequence = created.projection.program.sequence;
      const command = (suffix) =>
        service.command({
          programId,
          expectedSequence,
          clientMessageId: `message-pause-${suffix}`,
          actorRef: 'user:operator',
          originRef: `thread:thread-f311:message:message-pause-${suffix}`,
          action: {
            type: 'pause',
            reasonRef: { ownerFeatureId: 'F281', ownerStateRef: `decision:pause-${suffix}` },
          },
        });

      const results = await Promise.all([command('a'), command('b')]);
      assert.deepEqual(results.map((result) => result.outcome).sort(), ['appended', 'conflict']);
      assert.equal((await service.get(programId)).program.sequence, expectedSequence + 1);
    });

    it('atomically withdraws an active Program before recording forget retention', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      const forget = {
        programId,
        expectedSequence: created.projection.program.sequence,
        clientMessageId: 'message-forget-active',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:message-forget-active',
        action: {
          type: 'forget',
          ttlSeconds: 3_600,
          decisionRef: { ownerFeatureId: 'F281', ownerStateRef: 'decision:forget-active' },
          retentionActionRef: { ownerFeatureId: 'F281', ownerStateRef: 'retention:forget-active' },
        },
      };
      const result = await service.command(forget);
      const retry = await service.command(forget);

      assert.equal(result.outcome, 'appended');
      assert.equal(retry.outcome, 'duplicate');
      assert.deepEqual(retry.projection, result.projection);
      assert.equal(result.projection.program.lifecycle, 'terminal');
      assert.equal(result.projection.program.terminalDisposition, 'withdrawn');
      assert.equal(result.projection.program.retention.mode, 'forget_after');
      assert.equal(result.projection.program.sequence, created.projection.program.sequence + 2);
      assert.ok((await eventLog.ttl(programId)) > 0);
      const types = (await eventLog.read(programId)).map((entry) => entry.event.type);
      assert.deepEqual(types.slice(-2), ['program_withdrawn', 'retention_opted_in']);
    });

    it('never exposes an active+TTL crash window under concurrent reads', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      const forgetPromise = service.command({
        programId,
        expectedSequence: created.projection.program.sequence,
        clientMessageId: 'message-forget-race',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:message-forget-race',
        action: {
          type: 'forget',
          ttlSeconds: 3_600,
          decisionRef: { ownerFeatureId: 'F281', ownerStateRef: 'decision:forget-race' },
          retentionActionRef: { ownerFeatureId: 'F281', ownerStateRef: 'retention:forget-race' },
        },
      });
      const observations = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const snapshot = await eventLog.readWithTtl(programId);
          return { lifecycle: projectEvolutionProgram(snapshot.events).program.lifecycle, ttl: snapshot.ttl };
        }),
      );
      await forgetPromise;

      assert.equal(
        observations.some((observation) => observation.lifecycle === 'active' && observation.ttl > 0),
        false,
      );
    });
    it('expires Program tombstones and index with the log, then permits the same message to create again', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      await service.command({
        programId,
        expectedSequence: created.projection.program.sequence,
        clientMessageId: 'message-forget-before-recreate',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:message-forget-before-recreate',
        action: {
          type: 'forget',
          ttlSeconds: 3_600,
          decisionRef: { ownerFeatureId: 'F281', ownerStateRef: 'decision:forget-before-recreate' },
          retentionActionRef: { ownerFeatureId: 'F281', ownerStateRef: 'retention:forget-before-recreate' },
        },
      });

      const expiringKeys = [
        EvolutionProgramKeys.eventLog(programId),
        EvolutionProgramKeys.eventIds(programId),
        EvolutionProgramKeys.clientMessageIds(programId),
        EvolutionProgramKeys.programIndex(programId),
      ];
      for (const key of expiringKeys) assert.ok((await redis.ttl(key)) > 0);

      await redis.del(...expiringKeys);
      assert.deepEqual(await eventLog.listProgramIds('user:operator'), []);
      const recreated = await createProgram();
      assert.equal(recreated.outcome, 'appended');
      assert.equal(recreated.projection.program.programId, programId);
    });
  });
});

describe('program-lifecycle', () => {
  const REDIS_URL = process.env.REDIS_URL;
  const TEST_KEY_PREFIX = 'f311-program-lifecycle-test:';

  const targetRef = {
    ownerFeatureId: 'F202',
    ownerStateRef: 'skill:video-forge',
    version: 'v1',
  };

  describe('F311 Evolution Program lifecycle (Redis)', { skip: redisIsolationSkipReason(REDIS_URL) }, () => {
    let EvolutionProgramKeys;
    let EvolutionProgramService;
    let RedisEvolutionProgramEventLog;
    let redis;
    let eventLog;
    let service;
    let tick;

    before(async () => {
      assertRedisIsolationOrThrow(REDIS_URL, 'F311EvolutionProgramLifecycle');
      ({ EvolutionProgramKeys, RedisEvolutionProgramEventLog } = await import(
        '../dist/infrastructure/capability-evolution/program-event-log.js'
      ));
      ({ EvolutionProgramService } = await import('../dist/infrastructure/capability-evolution/program-service.js'));
      const { createRedisClient } = await import('@cat-cafe/shared/utils');
      redis = createRedisClient({ url: REDIS_URL, keyPrefix: TEST_KEY_PREFIX });
      await redis.ping();
    });

    after(async () => {
      if (!redis) return;
      await cleanupClientKeyspace(redis);
      await redis.quit();
    });

    beforeEach(async () => {
      await cleanupClientKeyspace(redis);
      tick = 0;
      eventLog = new RedisEvolutionProgramEventLog(redis);
      service = new EvolutionProgramService({
        eventLog,
        now: () => new Date(Date.parse('2026-08-31T20:00:00.000Z') + tick++ * 1_000).toISOString(),
      });
    });

    async function createProgram(clientMessageId = 'message-create-1') {
      return service.create({
        workspaceId: 'user:operator',
        targetRef,
        clientMessageId,
        actorRef: 'cat:codex-sol',
        originRef: `thread:thread-f311:message:${clientMessageId}`,
      });
    }

    it('creates one canonical Program with deterministic draft refs and typed blockers', async () => {
      const created = await createProgram();

      assert.equal(created.outcome, 'appended');
      assert.equal(created.projection.program.workspaceId, 'user:operator');
      assert.deepEqual(created.projection.program.objectRef, targetRef);
      assert.equal(created.projection.program.lifecycle, 'active');
      assert.equal(created.projection.program.stage, 'constituting');
      assert.match(created.projection.program.claimRef.ownerStateRef, /^evolution-claim:/);
      assert.match(created.projection.drafts.goal.ownerStateRef, /^evolution-goal-draft:/);
      assert.match(created.projection.drafts.economic.ownerStateRef, /^evolution-economic-draft:/);
      assert.match(created.projection.drafts.measurement.ownerStateRef, /^evolution-measurement-draft:/);
      assert.match(created.projection.drafts.roles.observer.ownerStateRef, /^evolution-role-draft:/);
      assert.match(created.projection.drafts.roles.calibrator.ownerStateRef, /^evolution-role-draft:/);
      assert.ok(created.projection.blockers.some((blocker) => blocker.code === 'measurement_certificate_missing'));
      assert.ok(created.projection.blockers.some((blocker) => blocker.code === 'calibrator_missing'));
      assert.equal(created.projection.nextAction.code, 'complete_constitution');
    });

    it('replays through a fresh service instance and lists only the caller workspace', async () => {
      const created = await createProgram();
      await service.create({
        workspaceId: 'user:someone-else',
        targetRef: { ownerFeatureId: 'F208', ownerStateRef: 'dossier:opus' },
        clientMessageId: 'message-other-user',
        actorRef: 'cat:opus',
        originRef: 'thread:other:message:message-other-user',
      });

      const restarted = new EvolutionProgramService({ eventLog: new RedisEvolutionProgramEventLog(redis) });
      assert.deepEqual(await restarted.get(created.projection.program.programId), created.projection);
      const listed = await restarted.list('user:operator');
      assert.deepEqual(
        listed.map((projection) => projection.program.programId),
        [created.projection.program.programId],
      );
    });

    it('scopes client idempotency to the Program instead of colliding across workspaces', async () => {
      const first = await createProgram('message-shared-by-two-workspaces');
      const second = await service.create({
        workspaceId: 'user:someone-else',
        targetRef: { ownerFeatureId: 'F208', ownerStateRef: 'dossier:opus' },
        clientMessageId: 'message-shared-by-two-workspaces',
        actorRef: 'cat:opus',
        originRef: 'thread:other:message:message-shared-by-two-workspaces',
      });

      assert.equal(first.outcome, 'appended');
      assert.equal(second.outcome, 'appended');
      assert.notEqual(first.projection.program.programId, second.projection.program.programId);
    });

    it('keeps active and terminal Program keys at TTL=-1 by default', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      const sequence = created.projection.program.sequence;

      const withdrawn = await service.command({
        programId,
        expectedSequence: sequence,
        clientMessageId: 'message-withdraw',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:message-withdraw',
        action: {
          type: 'withdraw',
          decisionRef: { ownerFeatureId: 'F281', ownerStateRef: 'decision:withdraw-f311' },
        },
      });

      assert.equal(withdrawn.outcome, 'appended');
      assert.equal(withdrawn.projection.program.lifecycle, 'terminal');
      assert.equal(await redis.ttl(EvolutionProgramKeys.eventLog(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.eventIds(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.clientMessageIds(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.programIndex(programId)), -1);
    });

    it('cancels an earlier forget TTL when the user explicitly switches to keep forever', async () => {
      const created = await createProgram();
      const programId = created.projection.program.programId;
      const withdrawn = await service.command({
        programId,
        expectedSequence: 1,
        clientMessageId: 'message-withdraw-before-retention-change',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:withdraw-before-retention-change',
        action: { type: 'withdraw', decisionRef: { ownerFeatureId: 'F281', ownerStateRef: 'decision:withdraw' } },
      });
      const forgetting = await service.command({
        programId,
        expectedSequence: withdrawn.projection.program.sequence,
        clientMessageId: 'message-forget-after',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:forget-after',
        action: {
          type: 'retention',
          mode: 'forget_after',
          ttlSeconds: 300,
          retentionActionRef: { ownerFeatureId: 'F281', ownerStateRef: 'retention:forget-after' },
        },
      });
      assert.ok((await redis.ttl(EvolutionProgramKeys.eventLog(programId))) > 0);

      const kept = await service.command({
        programId,
        expectedSequence: forgetting.projection.program.sequence,
        clientMessageId: 'message-keep-forever',
        actorRef: 'user:operator',
        originRef: 'thread:thread-f311:message:keep-forever',
        action: {
          type: 'retention',
          mode: 'keep_forever',
          retentionActionRef: { ownerFeatureId: 'F281', ownerStateRef: 'retention:keep-forever' },
        },
      });

      assert.equal(kept.projection.program.retention.mode, 'keep_forever');
      assert.equal(await redis.ttl(EvolutionProgramKeys.eventLog(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.eventIds(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.clientMessageIds(programId)), -1);
      assert.equal(await redis.ttl(EvolutionProgramKeys.programIndex(programId)), -1);
    });
  });
});

describe('program-origin', () => {
  const program = { programId: `evolution-program:${'a'.repeat(32)}`, workspaceId: 'user:operator' };
  const created = {
    programId: program.programId,
    originRef: 'thread:thread-original:invocation:inv-start:message:user-message',
    event: { type: 'program_created', workspaceId: program.workspaceId },
  };

  function setup({ events = [created], thread = { createdBy: 'operator', title: '让审阅更贴近原始需求' } } = {}) {
    const reads = [];
    const resolver = createEvolutionProgramOriginResolver({
      eventLog: {
        read: async (id) => {
          assert.equal(id, program.programId);
          return events;
        },
      },
      threadStore: {
        get: async (id) => {
          reads.push(id);
          return thread;
        },
      },
    });
    return { resolver, reads, thread };
  }

  describe('F311 source context remains F117-owned', () => {
    it('exposes only the authenticated creation cat as the continuation contact', async () => {
      const first = { ...created, actorRef: 'cat:codex-sol' };
      const { resolver } = setup({ events: [first, { ...first, actorRef: 'cat:opus5' }] });
      assert.equal((await resolver(program)).createdByCatId, 'codex-sol');
      for (const actorRef of ['user:operator', 'cat:codex-sol\n@opus5', 'browser:cat:opus5']) {
        assert.equal((await setup({ events: [{ ...created, actorRef }] }).resolver(program)).createdByCatId, undefined);
      }
    });
    it('reads the live creation conversation and follows title changes without changing the Program', async () => {
      const before = structuredClone(created);
      const { resolver, reads, thread } = setup();
      assert.deepEqual(await resolver(program), { threadId: 'thread-original', title: thread.title });
      thread.title = '审阅实验 · 新标题';
      assert.equal((await resolver(program)).title, thread.title);
      thread.deletedAt = 10;
      assert.equal(await resolver(program), undefined);
      assert.deepEqual(created, before);
      assert.deepEqual(reads, ['thread-original', 'thread-original', 'thread-original']);
    });
    it('withholds foreign, deleted and missing conversations', async () => {
      for (const thread of [
        null,
        { createdBy: 'other', title: 'private' },
        { createdBy: 'operator', title: 'deleted', deletedAt: 10 },
      ]) {
        assert.equal(await setup({ thread }).resolver(program), undefined);
      }
    });
    it('does not infer a thread from caller text, later commands or another Program stream', async () => {
      for (const events of [
        [],
        [{ ...created, programId: 'another-program' }],
        [{ ...created, event: { ...created.event, workspaceId: 'user:other' } }],
        [{ ...created, originRef: 'browser:operator:message:thread:thread-stolen:invocation:fake:message:fake' }],
        [{ ...created, originRef: 'agent-key:key:message:user-message' }, created],
      ]) {
        const { resolver, reads } = setup({ events });
        assert.equal(await resolver(program), undefined);
        assert.deepEqual(reads, []);
      }
    });
  });
});

describe('program-origin-routes', () => {
  const programId = `evolution-program:${'a'.repeat(32)}`;
  const projection = { program: { programId, workspaceId: 'user:operator' }, blockers: [], nextAction: {} };
  const origin = { threadId: 'thread-original', title: '让审阅更贴近原始需求', createdByCatId: 'codex-sol' };
  const apps = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function setup(userId) {
    const reads = [];
    const app = Fastify();
    if (userId)
      app.addHook('preHandler', async (request) => {
        request.sessionUserId = userId;
      });
    await app.register(capabilityEvolutionProgramRoutes, {
      service: { get: async () => projection, list: async () => [projection] },
      resolveOrigin: async (program) => {
        reads.push(program.programId);
        return origin;
      },
    });
    apps.push(app);
    return { app, reads };
  }

  describe('F311 source conversation is an authorized live read', () => {
    it('projects the same verified origin into the list, detail and promoted tab', async () => {
      const { app, reads } = await setup('operator');
      const detail = await app.inject(`/api/capability-evolution/programs/${programId}`);
      assert.equal(detail.statusCode, 200);
      assert.deepEqual(detail.json().origin, origin);
      assert.equal(detail.json().program.displayName, undefined);
      assert.equal(detail.headers['cache-control'], 'private, no-store');
      const list = await app.inject('/api/capability-evolution/programs');
      assert.deepEqual(list.json().programs[0].origin, origin);
      assert.equal(list.json().surfaces[0].title, '来自「让审阅更贴近原始需求」');
      assert.equal(list.headers['cache-control'], 'private, no-store');
      assert.equal(reads.length, 2);
    });
    it('never opens a source before authentication or outside the Program workspace', async () => {
      for (const userId of [undefined, 'other']) {
        const { app, reads } = await setup(userId);
        const detail = await app.inject(`/api/capability-evolution/programs/${programId}`);
        assert.equal(detail.statusCode, userId ? 404 : 401);
        const list = await app.inject('/api/capability-evolution/programs');
        assert.equal(list.statusCode, userId ? 200 : 401);
        if (userId) assert.deepEqual(list.json(), { programs: [], surfaces: [] });
        assert.deepEqual(reads, []);
      }
    });
  });
});

describe('program-read-consistency', () => {
  const registration = {
    status: 'registered',
    registrationRef: { ownerFeatureId: 'F192', ownerStateRef: 'eval-domain:eval:capability-evolution' },
    domainId: 'eval:capability-evolution',
    channels: ['event', 'quota', 'time'],
    policy: {
      mode: 'threshold_or_time',
      maxDetectionDelayHours: 168,
      cooldownHours: 24,
      eventSource: 'evolution-program-stream',
      threshold: { counter: 'connectedOwnerSurfaces', crossingAt: 2 },
    },
    nextEvaluationAt: '2026-09-13T03:00:00.000Z',
  };

  async function fixture(t, triggerRegistration) {
    const eventLog = new MemoryEventLog();
    const service = new EvolutionProgramService({ eventLog, triggerRegistration });
    const preparationService = new EvolutionProgramPreparationService({
      eventLog,
      projectProgram: (events) => service.project(events),
      dependencies: {
        messageStore: {},
        threadStore: {},
        invocationReader: { peekRecord: async () => null },
      },
    });
    const created = await service.create({
      workspaceId: 'user:operator',
      targetRef: { ownerFeatureId: 'F311', ownerStateRef: 'capability:read-consistency' },
      clientMessageId: 'read-consistency-create',
      actorRef: 'cat:codex-astra',
      originRef: 'thread:read-consistency:message:create',
    });
    const programId = created.projection.program.programId;
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.sessionUserId = 'operator';
    });
    await app.register(capabilityEvolutionProgramRoutes, { service, preparationService });
    t.after(() => app.close());
    return {
      eventLog,
      programId,
      async read() {
        const list = await app.inject('/api/capability-evolution/programs');
        const detail = await app.inject(`/api/capability-evolution/programs/${encodeURIComponent(programId)}`);
        assert.equal(list.statusCode, 200);
        assert.equal(detail.statusCode, 200);
        return { summary: list.json().programs[0], detail: detail.json() };
      },
    };
  }

  test('exact preparation reads preserve the registered trigger and next evaluation from the canonical Program', async (t) => {
    const { read, eventLog, programId } = await fixture(t, () => registration);
    const before = await eventLog.read(programId);
    const { summary, detail } = await read();
    assert.equal(summary.preparation, undefined, 'the list remains lightweight');
    assert.equal(detail.preparation.sections.object_map.current, null);
    assert.deepEqual(detail.program, summary.program);
    assert.deepEqual(detail.observation, summary.observation);
    assert.equal(detail.observation.nextEvaluationAt, registration.nextEvaluationAt);
    assert.deepEqual(await eventLog.read(programId), before, 'reads must not append Program events');
  });

  test('both readers follow live trigger changes without requiring a new Program sequence', async (t) => {
    let current = registration;
    const { read } = await fixture(t, () => current);
    const initial = await read();
    current = { ...registration, nextEvaluationAt: '2026-09-14T03:00:00.000Z' };
    const changed = await read();
    assert.equal(changed.detail.program.sequence, initial.detail.program.sequence);
    assert.deepEqual(changed.detail.observation, changed.summary.observation);
    assert.equal(changed.detail.observation.nextEvaluationAt, current.nextEvaluationAt);
    current = undefined;
    const unavailable = await read();
    assert.deepEqual(unavailable.detail.observation, unavailable.summary.observation);
    assert.equal(unavailable.detail.observation.trigger, undefined);
    assert.ok(unavailable.detail.observation.gaps.some((gap) => gap.code === 'trigger_registration_missing'));
  });

  test('preparation does not invent a registered trigger when the canonical reader has none', async (t) => {
    const { read } = await fixture(t, () => undefined);
    const { summary, detail } = await read();
    assert.deepEqual(detail.observation, summary.observation);
    assert.equal(detail.observation.nextEvaluationAt, undefined);
    assert.ok(detail.observation.gaps.some((gap) => gap.code === 'trigger_registration_missing'));
  });
});
