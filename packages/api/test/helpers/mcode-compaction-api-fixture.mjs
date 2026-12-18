import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { requestMcodeCompaction } from '../../dist/domains/cats/services/agents/providers/acp/mcode-native-compaction.js';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { nativeSessionControlRoutes } from '../../dist/routes/native-session-control-routes.js';

/** Real HTTP handler/controller/stores, scripted ACP replies, no user data or native model calls. */
export async function createMcodeCompactionApiFixture() {
  const threadId = 'usage_unavailable',
    catId = 'mcode-m3',
    userId = 'isolated-owner';
  const store = new SessionChainStore();
  const session = store.create({ catId, threadId, userId, cliSessionId: 'native-mcode-fixture', compressionCount: 0 });
  const contextEpochOwner = new ContextEpochOwner(new InMemoryContextEpochStore());
  await contextEpochOwner.resolve({
    catId,
    threadId,
    userId,
    disposition: {
      state: 'fresh',
      reason: 'no_prior_session',
      evidenceRef: 'fixture:start',
      runtimeSessionId: session.cliSessionId,
    },
  });
  const calls = [];
  const client = {
    async loadSession(sessionId) {
      calls.push('load');
      return { sessionId };
    },
    async *promptStream(sessionId, prompt) {
      calls.push(prompt);
      assert.equal(prompt, '/compact', 'missing usage must not create another native prompt');
      yield {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Compaction completed.\nMessages: 10 → 2',
          },
        },
      };
      return 'end_turn';
    },
    cancelSession() {},
  };
  const agentRegistry = new AgentRegistry();
  agentRegistry.register(catId, {
    async *invoke() {},
    requestNativeCompaction: (input) => requestMcodeCompaction({ ...input, client, workingDirectory: '/isolated' }),
  });
  const app = Fastify();
  await app.register(nativeSessionControlRoutes, {
    enabled: true,
    agentRegistry,
    contextEpochOwner,
    sessionChainStore: store,
    threadStore: { get: async (id) => (id === threadId ? { id, createdBy: userId } : null) },
    deliveryCursorStore: { getCursor: async () => 'same-cursor', getSeenCursor: async () => 'same-cursor' },
  });
  await app.ready();
  return { app, store, session, calls, contextEpochOwner, threadId, catId, headers: { 'x-cat-cafe-user': userId } };
}
