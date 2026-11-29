import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OrdinaryTaskHandoffService } from '../dist/domains/ball-custody/OrdinaryTaskHandoffService.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { requirePrivateControlSource } from '../dist/domains/cats/services/agents/invocation/private-control-source.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { RedisQueueLedgerStore } from '../dist/domains/cats/services/agents/invocation/queue-ledger/RedisQueueLedgerStore.js';
import { RedisAuthInvocationBackend } from '../dist/domains/cats/services/agents/invocation/RedisAuthInvocationBackend.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InvocationRecordStore } from '../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { TaskStore } from '../dist/domains/cats/services/stores/ports/TaskStore.js';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisTaskStore } from '../dist/domains/cats/services/stores/redis/RedisTaskStore.js';
import { RedisThreadStore } from '../dist/domains/cats/services/stores/redis/RedisThreadStore.js';
import { RedisTurnExecutionStore } from '../dist/domains/cats/services/stores/redis/RedisTurnExecutionStore.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { queueHttpFixture } from './helpers/1398-queue-http-fixture.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const owned = ownedRedisFixture('wakeup-source');

for (const backend of ['memory', 'redis'])
  for (const crossThread of [false, true])
    for (const mode of ['prestart', 'response'])
      for (const barrier of [null, 'release_execution', 'update']) {
        test(`${backend}: ${crossThread ? 'cross-thread' : 'same-thread'} ${mode} ${barrier ?? 'normal'} failure can search and resume its home Task after Queue retirement`, async (t) => {
          const redis = backend === 'redis' ? owned.client(`${randomUUID()}:`) : undefined;
          const turns = redis ? new RedisTurnExecutionStore(redis) : new InMemoryTurnExecutionStore();
          const registry = new InvocationRegistry(
            redis ? { backend: new RedisAuthInvocationBackend(redis) } : undefined,
          );
          const f = await queueHttpFixture(
            t,
            redis
              ? {
                  registry,
                  turnExecutionStore: turns,
                  messageStore: new RedisMessageStore(redis),
                  threadStore: new RedisThreadStore(redis),
                  ledgerStore: new RedisQueueLedgerStore(redis),
                }
              : { registry, turnExecutionStore: turns },
          );
          const workspace = await mkdtemp(join(tmpdir(), 'wakeup-source-workspace-'));
          t.after(() => rm(workspace, { recursive: true, force: true }));
          const home = crossThread ? await f.threads.create('owner', 'Actual source owner', workspace) : f.thread;
          await f.threads.updateProjectPath(home.id, workspace);
          const tasks = redis ? new RedisTaskStore(redis) : new TaskStore();
          const accepted = await f.messages.append({
            from: { kind: 'user', userId: 'owner' },
            userId: 'owner',
            threadId: home.id,
            content: 'Remember the accepted scope',
            mentions: [],
            timestamp: Date.now() - 1000,
          });
          const task = await tasks.create({
            threadId: home.id,
            userId: 'owner',
            createdBy: 'codex',
            title: 'Continue the existing scope',
            why: 'WIP',
            ownerCatId: 'codex',
            sourceMessageId: accepted.id,
          });
          const records = new InvocationRecordStore();
          const sockets = { emitToUser() {}, broadcastAgentMessage() {}, broadcastToRoom() {} };
          const handoffs = new OrdinaryTaskHandoffService({ tasks, messages: f.messages, threads: f.threads, turns });
          const processor = new QueueProcessor({
            queue: f.queue,
            invocationTracker: new InvocationTracker(),
            invocationRecordStore: records,
            messageStore: f.messages,
            threadStore: f.threads,
            router: f.router,
            socketManager: sockets,
            log: { info() {}, warn() {}, error() {} },
          });
          await f.app.register(callbacksRoutes, {
            registry,
            messageStore: f.messages,
            threadStore: f.threads,
            taskStore: tasks,
            ordinaryTaskHandoffs: handoffs,
            turnExecutionStore: turns,
            socketManager: sockets,
            router: f.router,
            invocationRecordStore: records,
            invocationQueue: f.queue,
            queueProcessor: processor,
            evidenceStore: {
              search: async () => [],
              getByAnchor: async () => null,
              readMessagePassageState: () => ({ current: true, suppressThreadTitle: false }),
              searchMessagePassages: async () => ({
                passages: [
                  {
                    docAnchor: `thread-${home.id}`,
                    passageId: `msg-${accepted.id}`,
                    threadId: home.id,
                    messageId: accepted.id,
                    content: accepted.content,
                    match: 'lexical',
                  },
                ],
                meta: { effectiveMode: 'lexical', candidateLimit: 2000, truncated: false, freshness: 'unknown' },
              }),
            },
            reflectionService: { reflect: async () => '' },
          });
          let observed;
          let raceTask;
          f.agents.get('codex').invoke = async function* (_prompt, options) {
            const env = options.callbackEnv;
            const headers = {
              'x-invocation-id': env.CAT_CAFE_INVOCATION_ID,
              'x-callback-token': env.CAT_CAFE_CALLBACK_TOKEN,
            };
            const auth = await registry.verify(headers['x-invocation-id'], headers['x-callback-token']);
            assert.equal(auth.ok, true);
            assert.equal(
              auth.record.triggerSource.kind,
              crossThread || mode === 'prestart' ? 'private_control' : 'message',
            );
            if (auth.record.triggerSource.kind === 'private_control') {
              assert.equal(auth.record.originTriggerMessageId, undefined);
              for (const forged of [
                { ...auth.record.triggerSource, admissionFingerprint: 'f'.repeat(64) },
                { ...auth.record.triggerSource, userId: 'other-user' },
                { ...auth.record.triggerSource, threadId: 'other-thread' },
                { ...auth.record.triggerSource, targetCatIds: ['gemini'] },
                {
                  ...auth.record.triggerSource,
                  persistentSourceCoords: {
                    ...auth.record.triggerSource.persistentSourceCoords,
                    failureMessageId: accepted.id,
                  },
                },
              ])
                await assert.rejects(requirePrivateControlSource(forged, auth.record, f.messages, f.queue));
              assert.equal(
                await f.queue.readPrivateAdmissionFingerprint(home.id, auth.record.triggerSource.queueEntryId),
                auth.record.triggerSource.admissionFingerprint,
              );
            }
            assert.equal(f.queue.list(home.id, 'owner').length, 0, 'the live wake Queue row has already retired');
            const search = await f.app.inject({
              headers,
              url: '/api/callbacks/search-evidence?q=accepted&resultUnit=message&mode=lexical',
            });
            assert.equal(search.statusCode, 200, search.body);
            assert.deepEqual(
              search.json().results.map((row) => row.messageId),
              [accepted.id],
            );
            if (auth.record.triggerSource.kind === 'private_control') {
              const unassigned = await tasks.create({
                threadId: home.id,
                userId: 'owner',
                createdBy: 'user',
                title: 'Control wakes cannot acquire unassigned work',
              });
              const denied = await f.app.inject({
                method: 'POST',
                url: '/api/callbacks/update-task',
                headers,
                payload: { taskId: unassigned.id, expectedOwnerRevision: 0, status: 'doing' },
              });
              assert.equal(denied.statusCode, 409, denied.body);
              assert.equal((await tasks.get(unassigned.id)).ownerCatId, null);
            }
            const update = (data) =>
              f.app.inject({
                method: 'POST',
                url: '/api/callbacks/update-task',
                headers,
                payload: { taskId: task.id, expectedOwnerRevision: 0, ...data },
              });
            const why = await update({ why: 'Failure recorded; continuing the original work' });
            assert.equal(why.statusCode, 200, why.body);
            const doing = await update({ status: 'doing' });
            assert.equal(doing.statusCode, 200, doing.body);
            const current = await tasks.get(task.id);
            assert.equal(current.executionRef.invocationId, headers['x-invocation-id']);
            const bound = await f.messages.getById(current.executionRef.sourceMessageId);
            assert.equal(bound.threadId, home.id);
            assert.notEqual(bound.lifecycle?.kind, 'delivery_failure');
            assert.equal(current.why, 'Failure recorded; continuing the original work');
            const coords = auth.record.triggerSource.persistentSourceCoords;
            const originalId = Array.isArray(coords) ? coords[0].sourceMessageId : coords.sourceMessageId;
            if (barrier) {
              const before = structuredClone(await tasks.get(raceTask.id));
              const mutate = tasks.mutateOrdinaryTask.bind(tasks);
              let reached = false;
              tasks.mutateOrdinaryTask = async (command, fence) => {
                if (command.taskId === raceTask.id && command.kind === barrier && !reached) {
                  reached = true;
                  await f.messages.softDelete(originalId, 'owner');
                }
                return mutate(command, fence);
              };
              const refused = await f.app.inject({
                method: 'POST',
                url: '/api/callbacks/update-task',
                headers,
                payload: {
                  taskId: raceTask.id,
                  expectedOwnerRevision: 0,
                  why: 'Cannot commit after source withdrawal',
                },
              });
              assert.ok(reached, 'real Task commit barrier was reached');
              assert.equal(refused.statusCode, 409, refused.body);
              const after = await tasks.get(raceTask.id);
              assert.equal(after.why, before.why);
              assert.deepEqual(after.executionRef ?? null, barrier === 'update' ? null : before.executionRef);
              assert.equal(
                await handoffs.releaseStoppedExecution(after),
                true,
                'independent teardown can still finish',
              );
            } else await f.messages.softDelete(originalId, 'owner');
            const beforeRevokedWrite = structuredClone(await tasks.get(task.id));
            const revokedSearch = await f.app.inject({
              headers,
              url: '/api/callbacks/search-evidence?q=accepted&resultUnit=message&mode=lexical',
            });
            assert.equal(revokedSearch.statusCode, 403, revokedSearch.body);
            const revokedWrite = await update({ why: 'Must not commit after original input withdrawal' });
            assert.equal(revokedWrite.statusCode, 409, revokedWrite.body);
            assert.deepEqual(await tasks.get(task.id), beforeRevokedWrite);
            assert.ok((await f.messages.getById(originalId)).deletedAt);
            observed = true;
            yield { type: 'text', catId: 'codex', content: 'Continuing the existing work', timestamp: Date.now() };
            yield { type: 'done', catId: 'codex', timestamp: Date.now() };
          };
          if (barrier) {
            const old = await registry.create('owner', 'codex', home.id, undefined, undefined, undefined, accepted.id);
            await turns.createRunning({
              invocationId: old.invocationId,
              parentInvocationId: old.invocationId,
              userId: 'owner',
              threadId: home.id,
              catId: 'codex',
              executionKind: 'ordinary',
              providerLifecycleTracked: true,
              startedAt: Date.now(),
            });
            raceTask = await tasks.create({
              threadId: home.id,
              userId: 'owner',
              createdBy: 'codex',
              title: 'Keep stopped binding until an authorized cleanup',
              why: 'Old work',
              ownerCatId: 'codex',
              sourceMessageId: accepted.id,
            });
            const bound = await f.app.inject({
              method: 'POST',
              url: '/api/callbacks/update-task',
              headers: { 'x-invocation-id': old.invocationId, 'x-callback-token': old.callbackToken },
              payload: { taskId: raceTask.id, expectedOwnerRevision: 0, status: 'doing' },
            });
            assert.equal(bound.statusCode, 200, bound.body);
            await turns.transitionTerminal(old.invocationId, {
              status: 'succeeded',
              endedAt: Date.now(),
              providerTeardownAt: Date.now(),
            });
          }
          const sender = await registry.create('owner', 'codex', home.id, undefined, undefined, undefined, accepted.id);
          await turns.createRunning({
            invocationId: sender.invocationId,
            parentInvocationId: sender.invocationId,
            userId: 'owner',
            threadId: home.id,
            catId: 'codex',
            executionKind: 'ordinary',
            startedAt: Date.now(),
          });
          const sent = await f.app.inject({
            method: 'POST',
            url: '/api/callbacks/post-message',
            headers: { 'x-invocation-id': sender.invocationId, 'x-callback-token': sender.callbackToken },
            payload: { threadId: f.thread.id, content: '@gemini\nPlease handle the accepted work.' },
          });
          assert.equal(sent.statusCode, 200, sent.body);
          if (mode === 'prestart')
            f.agents.markUnavailable('gemini', { code: 'rejected-account-binding', message: 'offline' });
          else
            f.agents.get('gemini').invoke = async function* () {
              yield { type: 'error', catId: 'gemini', error: 'provider network unavailable', timestamp: Date.now() };
              yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
            };
          f.router.refreshFromRegistry(f.agents);
          const [target] = f.queue.list(f.thread.id, 'owner');
          let finishedTarget;
          const targetDone = new Promise((resolve) => {
            finishedTarget = resolve;
          });
          processor.registerEntryCompleteHook(target.id, finishedTarget, 'gemini');
          await processor.requestDrain(f.thread.id);
          if (mode === 'response') await targetDone;
          const [wake] = f.queue.list(home.id, 'owner');
          assert.ok(wake, 'failure created an exact origin return');
          const completion = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('source caller did not complete')), 10000);
            t.after(() => clearTimeout(timer));
            processor.registerEntryCompleteHook(
              wake.id,
              (_id, status) => {
                clearTimeout(timer);
                resolve(status);
              },
              'codex',
            );
          });
          await processor.requestDrain(home.id);
          assert.equal(await completion, 'succeeded');
          assert.equal(observed, true, 'provider performed the HTTP callbacks');
          assert.equal((await tasks.get(task.id)).status, 'doing');
          assert.equal(f.queue.list(home.id, 'owner').length, 0);
        });
      }
