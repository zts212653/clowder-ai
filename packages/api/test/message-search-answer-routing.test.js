import assert from 'node:assert/strict';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { routeParallel } from '../dist/domains/cats/services/agents/routing/route-parallel.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

for (const [name, route] of [
  ['serial', routeSerial],
  ['parallel', routeParallel],
]) {
  for (const outcome of ['completed', 'failed', 'no-text']) {
    test(
      name + ' ' + outcome + ' hands the exact final response coordinates to turn.ended',
      { timeout: 5000 },
      async () => {
        const messages = new MessageStore();
        const owner = 'owner';
        const threadId = 'origin';
        const catId = 'opus';
        const source = messages.append({
          from: { kind: 'user', userId: owner },
          userId: owner,
          threadId,
          content: 'Explain the decision.',
          mentions: [],
          timestamp: Date.now(),
        });
        const registry = new LifecycleHookRegistry();
        const ended = Promise.withResolvers();
        registry.register(
          { pluginId: 'fixture.answer-owner', pluginInstanceId: 'answer-owner-instance' },
          [{ type: 'lifecycle-hook', id: 'ended', hook: 'turn.ended', method: 'ended' }],
          async (_id, _method, payload) => {
            ended.resolve(payload);
          },
          new AbortController().signal,
        );
        let invocationId;
        let responseId;
        const dependencies = {
          services: {
            [catId]: {
              supportsToolExecutionPolicy: () => true,
              async *invoke() {
                if (outcome === 'failed')
                  yield { type: 'error', catId, error: 'isolated provider failure', timestamp: Date.now() };
                else if (outcome !== 'no-text')
                  yield { type: 'text', catId, content: 'Exact final answer.', timestamp: Date.now() };
                yield { type: 'done', catId, timestamp: Date.now() };
              },
            },
          },
          messageStore: messages,
          invocationDeps: {
            registry: new InvocationRegistry(),
            sessionManager: {
              get: async () => null,
              getOrCreate: async () => ({}),
              resolveWorkingDirectory: () => '/tmp/test',
            },
            threadStore: null,
            apiUrl: 'http://127.0.0.1:49153',
            messageStore: messages,
            turnLifecycleHooks: new HostTurnLifecycleHooks(registry, () => true),
          },
          socketManager: { broadcastToRoom() {} },
        };
        const events = await Array.fromAsync(
          route(dependencies, [catId], source.content, owner, threadId, {
            currentUserMessageId: source.id,
            ownerAuthProvenance: 'strict',
            humanDispositionInvocationOrigin: 'direct_owner',
            async onLifecycleInvocationStarted(input) {
              invocationId = input.invocationId;
              const reply = messages.append({
                from: { kind: 'agent', catId: input.catId },
                userId: owner,
                threadId: input.threadId,
                content: '',
                mentions: [],
                origin: 'stream',
                timestamp: input.startedAt,
                idempotencyKey: 'message-lifecycle-response:' + input.invocationId,
                lifecycle: {
                  kind: 'response',
                  orderKey: input.startedAt + ':' + input.invocationId,
                  invocationId: input.invocationId,
                  targetId: input.catId,
                  inputEntryIds: ['entry'],
                  inputMessageIds: [source.id],
                  status: 'processing',
                  startedAt: input.startedAt,
                },
              });
              responseId = reply.id;
              return { responseMessageId: responseId, priorFrontierMessageId: null };
            },
          }),
        );
        const payload = await ended.promise;
        assert.equal(payload.ownerUserId, owner);
        assert.equal(payload.userMessageRef, source.id);
        assert.equal(payload.invocationId, invocationId);
        assert.equal(payload.threadId, threadId);
        assert.equal(payload.catId, catId);
        assert.equal(payload.status, outcome === 'failed' ? 'failed' : 'completed');
        assert.equal(payload.assistantMessageRef, outcome === 'failed' ? undefined : responseId);
        assert.equal(
          events.some(({ type }) => type === 'text'),
          outcome === 'completed',
        );
      },
    );
  }
}
