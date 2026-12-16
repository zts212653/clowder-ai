import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairedContribution } from '../../mcp-server/test/helpers/paired-tools.mjs';
import { registerCallbackRememberRoutes } from '../.tmp/integration-tests/routes/callback-remember-routes.mjs';
import { registerProfileProposalPluginCapture } from '../.tmp/integration-tests/routes/memory/profile-proposal-plugin-routes.mjs';
import { tasteProposalPluginRoutes } from '../.tmp/integration-tests/routes/memory/taste-proposal-plugin-routes.mjs';
import { registerCallbackMatterMemoryRoutes } from '../.tmp/integration-tests/routes/memory-matter-routes.mjs';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { nativeWatcherAvailable, watcherNativeFixture } from './helpers/watcher-native-fixture.js';
import { watcherWorld } from './helpers/watcher-world.js';

test(
  'a quiet native watcher uses code mode to write/read matters and submit profile/taste approval proposals',
  { timeout: 45000, skip: !nativeWatcherAvailable },
  async () => {
    const w = { ...(await watcherWorld()), contributions: pairedContribution };

    const calls = [];
    const matterId = 'matter-quiet-watcher-fixture';
    const readRef = { kind: 'matter', matterId, expectedRevision: 1 };
    let sourceQuote;
    const provider = {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push({ operation: command.operation, owner: caller.userId, input: command.input });
        const proposalId = command.input.clientRequestId;
        if (command.operation === 'taste.propose')
          return { status: 'returned', value: { proposalId, status: 'pending' } };
        assert.equal(command.operation, 'profile.propose');
        return {
          status: 'returned',
          value: {
            proposalId,
            status: 'pending',
            messageId: 'profile-card',
            diff: {
              beforeRevision: '',
              afterRevision: 'sha256:' + 'a'.repeat(64),
              identical: false,
              initialWrite: true,
              addedLineCount: 1,
              removedLineCount: 0,
              hunkCount: 1,
              unifiedDiff: '+ proposal',
            },
          },
        };
      },
    };
    const old = process.env.F335_WATCHER_REVIEW_RED_MODULE
      ? (await import(process.env.F335_WATCHER_REVIEW_RED_MODULE)).runWatcherInvocation
      : undefined;
    const f = await watcherNativeFixture(w, {
      model: 'gpt-6.1-sol',
      ...(old ? { invoke: old } : {}),
      async configure({ app }) {
        const sockets = { emitToUser() {}, broadcastToRoom() {} };
        await app.register(async (scope) => {
          registerCallbackAuthHook(scope, w.registry);
          registerCallbackMatterMemoryRoutes(scope, (caller) => ({
            async write(_actor, input) {
              await caller.assertCurrent();
              sourceQuote = input.sources[0].quote;
              calls.push({ operation: 'matter.write', owner: caller.userId, input });
              return { outcome: 'applied', matter: { matterId, revision: 1 } };
            },
            async readForInvocation(authorizedScope, _catId, id) {
              await caller.assertCurrent();
              assert.equal(id, matterId);
              calls.push({ operation: 'matter.read_for_invocation', owner: authorizedScope.ownerUserId });
              return { matterId, revision: 1, entries: [{ quote: sourceQuote }] };
            },
          }));
          registerCallbackRememberRoutes(scope, {
            registry: w.registry,
            messageStore: w.messages,
            socketManager: sockets,
          });
          registerProfileProposalPluginCapture(scope, provider, w.registry, sockets.emitToUser);
        });
        await app.register(tasteProposalPluginRoutes, { registry: w.registry, provider });
      },
    });
    try {
      const original = await w.messages.append({
        userId: 'watcher-owner',
        threadId: w.thread.id,
        from: { kind: 'user', userId: 'watcher-owner' },
        content: '这是一条测试人物线索；界面用词要像家人。',
        timestamp: Date.now(),
        mentions: [],
      });
      const [source] = await w.work('RAW_INCREMENT_12', { currentUserMessageId: original.id });
      f.state.quiet = true;
      f.state.codeMode = true;
      f.state.toolPlan = [
        {
          name: 'cat_cafe_remember',
          args: {
            clientRequestId: 'quiet-memory-batch',
            items: [
              {
                itemId: 'matter',
                target: 'matter',
                payload: {
                  operation: 'create',
                  requestId: 'quiet-memory-matter',
                  title: '守望测试原话',
                  sources: [
                    {
                      threadId: original.threadId,
                      messageId: original.id,
                      segment: 'body',
                      start: 0,
                      end: original.content.length,
                      quote: original.content,
                    },
                  ],
                },
              },
              {
                itemId: 'profile',
                target: 'profile',
                payload: {
                  afterContent: '测试人物线索，待 owner 批准。',
                  rationale: '原话中的稳定线索',
                  signalKind: 'cat-declared',
                  targetLayer: 'corpus',
                  clientRequestId: 'quiet-profile',
                },
              },
              {
                itemId: 'taste',
                target: 'taste',
                payload: {
                  scene: '守望测试',
                  quote: '界面用词要像家人',
                  tags: ['测试'],
                  dimension: 'authentic-expression',
                  privacy: 'sensitive',
                  clientRequestId: 'quiet-taste',
                },
              },
            ],
          },
        },
        { name: 'cat_cafe_search_evidence', args: {} },
        {
          name: 'cat_cafe_read_memory',
          args: { ref: readRef },
        },
      ];
      const session = await f.run(source, AbortSignal.timeout(30000));
      assert.equal(session.watcherState.afterSequence, source.settledSequence);
      assert.equal(f.enqueues.length, 0);
      const toolResults = f.requests
        .at(-1)
        .body.input.filter((item) => item.type === 'custom_tool_call_output')
        .map((item) => String(item.output).slice(0, 600));
      assert.deepEqual(
        calls.map(({ operation }) => operation),
        ['matter.write', 'profile.propose', 'taste.propose', 'matter.read_for_invocation'],
        JSON.stringify(toolResults),
      );
      assert.ok(calls.every(({ owner }) => owner === 'watcher-owner'));
      assert.equal(sourceQuote, original.content);
    } finally {
      await f.close();
    }
  },
);
