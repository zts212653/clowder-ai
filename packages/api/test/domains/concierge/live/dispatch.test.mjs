import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InvocationQueue } from '../../../../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InMemoryQueueLedgerStore } from '../../../../dist/domains/cats/services/agents/invocation/queue-ledger/InMemoryQueueLedgerStore.js';
import { settleLifecycleResponseInputs } from '../../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { LiveCompanionSessions } from '../../../../src/domains/concierge/live/LiveCompanionSessions.ts';
import { enrichQueueEntries } from '../../../../src/utils/queue-enrichment.ts';
import {
  assertDeliveredLiveSource as delivered,
  createCanonicalLiveSourceFixture as fixture,
  assertPendingLiveSource as pending,
} from '../../../helpers/1398-live-source-fixture.mjs';

describe('dispatch-adoption', () => {
  // No separate completeAdopted/receipt protocol: the exact admitted native
  // child accepts the body through the same HTTP/MCP full-context entry point.
  for (const transport of ['http', 'mcp']) {
    test(
      'production Host ' + transport + ' binds body delivery to one native child and rejects reuse after close',
      async () => {
        const sessions = new LiveCompanionSessions();
        const f = await fixture({ requested: 'continue_current', boundParentInvocationId: 'live-parent' }, 'agent', {
          targetCats: ['codex-astra'],
          withLiveCarrierOperation: sessions.withCarrierOperation.bind(sessions),
        });
        let mcp, call;
        try {
          const apiUrl = await f.app.listen({ port: 0, host: '127.0.0.1' });
          call = await sessions.prepare({
            binding: { userId: 'owner', threadId: 'home', catId: 'codex-astra', callId: 'call' },
            messageStore: f.store,
            mcpDistDir: resolve('../mcp-server/dist'),
            allowedDirectories: [resolve('../../docs')],
            verifyNativeBinding: async () => true,
            publish() {},
          });
          await sessions.claim(call.id, 'owner', 'home', ['codex-astra']);
          const config = await call.configure({
            CAT_CAFE_API_URL: apiUrl,
            CAT_CAFE_USER_ID: 'owner',
            CAT_CAFE_THREAD_ID: 'home',
            CAT_CAFE_CAT_ID: 'codex-astra',
            CAT_CAFE_INVOCATION_ID: f.auth.invocationId,
            CAT_CAFE_CALLBACK_TOKEN: f.auth.callbackToken,
          });
          await call.ready('native', { request: async () => ({}), submitText: async () => 'unused' });
          const meta = { threadId: 'native', 'x-codex-turn-metadata': { thread_id: 'native', turn_id: 'native-turn' } };
          await call.observe({ method: 'turn/started', params: { threadId: 'native', turn: { id: 'native-turn' } } });
          if (transport === 'mcp') {
            const server = config.mcp_servers['cat-cafe-collab'];
            mcp = new Client({ name: 'canonical-live-delivery', version: '1' });
            await mcp.connect(
              new StdioClientTransport({ command: server.command, args: server.args, env: server.env, stderr: 'pipe' }),
            );
            const tools = new Set((await mcp.listTools()).tools.map((tool) => tool.name));
            assert.equal(tools.has('cat_cafe_complete_a2a_dispatch'), false); // mcp-cutover-negative-reference: absence
            const anchor = await mcp.callTool({ name: 'cat_cafe_get_thread_context', arguments: {}, _meta: meta });
            assert.notEqual(anchor.isError, true, JSON.stringify(anchor));
            await pendingSingle(f);
            const body = await mcp.callTool({
              name: 'cat_cafe_get_thread_context',
              arguments: { responseMode: 'full' },
              _meta: meta,
            });
            assert.notEqual(body.isError, true, JSON.stringify(body));
            assert.match(JSON.stringify(body), new RegExp(f.message.id));
          } else {
            const anchor = await f.app.inject({
              method: 'GET',
              url: '/api/callbacks/thread-context',
              headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': f.auth.callbackToken },
            });
            assert.equal(anchor.statusCode, 200);
            await pendingSingle(f);
            assert.equal((await f.read()).statusCode, 200);
          }
          const source = f.store.getById(f.message.id);
          assert.deepEqual(f.queue.list('home', 'owner'), []);
          assert.equal(source.lifecycle.dispatchRefs.length, 1);
          assert.equal(source.lifecycle.dispatchRefs[0].statusMessageId, f.response.id);
          assert.equal(source.lifecycle.dispatchRefs[0].phase, 'dispatched');
          assert.equal(f.store.getById(f.response.id).lifecycle.status, 'processing');
          const refs = structuredClone(source.lifecycle.dispatchRefs);
          await call.observe({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'native-turn' } } });
          if (mcp) {
            const denied = await mcp.callTool({
              name: 'cat_cafe_get_thread_context',
              arguments: { responseMode: 'full' },
              _meta: meta,
            });
            assert.equal(denied.isError, true, 'completed native turn cannot reuse callback credentials');
          }
          await call.stop();
          assert.equal((await f.read()).statusCode, 409);
          assert.deepEqual(f.store.getById(f.message.id).lifecycle.dispatchRefs, refs);
          assert.equal(
            f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length,
            1,
          );
        } finally {
          await mcp?.close();
          await sessions.close();
          await f.close();
        }
      },
    );
  }
  async function pendingSingle(f) {
    assert.deepEqual((await f.queue.getDurableEntry('home', f.entry.id)).targets, ['codex-astra']);
    assert.equal(f.store.getById(f.message.id).lifecycle.dispatchRefs?.length ?? 0, 0);
  }
});

describe('dispatch-immediate-stop', () => {
  const intent = { requested: 'continue_current', boundParentInvocationId: 'live-parent' };
  for (const termination of ['stop', 'fail']) {
    test('an authenticated, admitted body delivery drains through immediate native ' + termination, async (t) => {
      const sessions = new LiveCompanionSessions();
      const f = await fixture(intent, 'agent', {
        withLiveCarrierOperation: sessions.withCarrierOperation.bind(sessions),
      });
      t.after(async () => {
        await sessions.close();
        await f.close();
      });
      const call = await sessions.prepare({
        binding: { userId: 'owner', threadId: 'home', catId: 'codex-astra', callId: 'call' },
        messageStore: f.store,
        mcpDistDir: resolve('../mcp-server/dist'),
        allowedDirectories: [resolve('../../docs')],
        verifyNativeBinding: async () => true,
        publish() {},
      });
      await sessions.claim(call.id, 'owner', 'home', ['codex-astra']);
      await call.configure({
        CAT_CAFE_API_URL: 'http://localhost:3012',
        CAT_CAFE_USER_ID: 'owner',
        CAT_CAFE_THREAD_ID: 'home',
        CAT_CAFE_CAT_ID: 'codex-astra',
        CAT_CAFE_INVOCATION_ID: f.auth.invocationId,
        CAT_CAFE_CALLBACK_TOKEN: f.auth.callbackToken,
      });
      await call.ready('native', { request: async () => ({}), submitText: async () => 'unused' });
      const commit = f.store.commitLifecycleAppendAdmission.bind(f.store);
      let enter, release;
      const entered = new Promise((r) => {
        enter = r;
      });
      const barrier = new Promise((r) => {
        release = r;
      });
      f.store.commitLifecycleAppendAdmission = async (input) => {
        enter();
        await barrier;
        return commit(input);
      };
      const accepted = f.read().then((r) => r);
      await entered;
      let drained = false;
      const stopped = (termination === 'stop' ? call.stop() : call.fail(new Error('fixture failure'))).then(() => {
        drained = true;
      });
      try {
        assert.equal((await f.read()).statusCode, 409);
        assert.equal(drained, false, 'native terminal waits for the accepted durable admission');
      } finally {
        release();
      }
      assert.equal((await accepted).statusCode, 200);
      await stopped;
      await delivered(f);
      assert.equal((await f.read()).statusCode, 409);
      assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length, 1);
      assert.equal(
        f.store.getById(f.response.id).lifecycle.status,
        'processing',
        'source delivery does not itself terminalize the independent native execution',
      );
    });
  }

  test('a request that has not authenticated before the closing fence acquires no pending source', async (t) => {
    const f = await fixture(intent);
    t.after(f.close);
    f.gate.close();
    const scheduled = f.read();
    assert.equal((await scheduled).statusCode, 409);
    await pending(f);
    assert.deepEqual(f.store.getById(f.response.id).lifecycle.inputMessageIds, []);
  });

  test('invalid callback credentials cannot borrow the live lease or mutate source ownership', async (t) => {
    const f = await fixture(intent);
    t.after(f.close);
    const denied = await f.app.inject({
      method: 'GET',
      url: '/api/callbacks/thread-context?responseMode=full',
      headers: { 'x-invocation-id': f.auth.invocationId, 'x-callback-token': 'wrong' },
    });
    assert.equal(denied.statusCode, 401);
    await pending(f);
    assert.deepEqual(f.store.getById(f.response.id).lifecycle.inputMessageIds, []);
  });
});

describe('dispatch-publication', () => {
  const intent = { requested: 'continue_current', boundParentInvocationId: 'live-parent' };
  for (const targetCats of [['codex-astra'], ['codex-astra', 'kimi']]) {
    test(
      'full Live delivery publishes committed pending targets; F5 joins the same authority: ' + targetCats,
      async (t) => {
        const events = [];
        const f = await fixture(intent, 'agent', {
          targetCats,
          socketManager: {
            emitToUser(owner, event, payload) {
              events.push({ owner, event, payload });
            },
            broadcastToRoom() {},
            broadcastAgentMessage() {},
          },
        });
        t.after(f.close);
        assert.equal((await f.read()).statusCode, 200);
        const update = events.filter((e) => e.event === 'queue_updated').at(-1);
        assert.ok(update);
        assert.equal(update.owner, 'owner');
        assert.equal(update.payload.threadId, 'home');
        assert.deepEqual(
          update.payload.queue.map((e) => e.targetCats),
          targetCats.length === 1 ? [] : [['kimi']],
        );
        const hydrated = await enrichQueueEntries(f.queue.list('home', 'owner'), f.store);
        assert.deepEqual(
          hydrated.map((e) => ({ id: e.id, targets: e.targetCats })),
          update.payload.queue.map((e) => ({ id: e.id, targets: e.targetCats })),
        );
        const refs = structuredClone(f.store.getById(f.message.id).lifecycle.dispatchRefs);
        assert.equal(refs.length, 1);
        assert.equal(refs[0].statusMessageId, f.response.id);
        assert.equal(refs[0].phase, 'dispatched');
        for (let i = 0; i < 2; i++) assert.equal((await f.read()).statusCode, 200);
        assert.deepEqual(f.store.getById(f.message.id).lifecycle.dispatchRefs, refs);
        assert.equal(f.store.getById(f.response.id).lifecycle.status, 'processing');
        assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.from.kind === 'system').length, 0);
      },
    );
  }

  test('a lost socket publication cannot undo delivered History or re-dispatch on full-read replay', async (t) => {
    let fail = true;
    const f = await fixture(intent, 'agent', {
      socketManager: {
        emitToUser(_owner, event) {
          if (event === 'queue_updated' && fail) {
            fail = false;
            throw new Error('fixture socket unavailable');
          }
        },
        broadcastToRoom() {},
        broadcastAgentMessage() {},
      },
    });
    t.after(f.close);
    const first = await f.read();
    assert.notEqual(first.statusCode, 200, first.body);
    const before = structuredClone(f.store.getById(f.message.id).lifecycle.dispatchRefs);
    assert.equal(before.length, 1, 'committed delivery survives a lost live projection');
    assert.equal(before[0].statusMessageId, f.response.id);
    assert.deepEqual((await f.queue.getDurableEntry('home', f.entry.id)).targets, ['kimi']);
    assert.equal((await f.read()).statusCode, 200);
    assert.deepEqual(f.store.getById(f.message.id).lifecycle.dispatchRefs, before);
    const f5 = await enrichQueueEntries(f.queue.list('home', 'owner'), f.store);
    assert.deepEqual(
      f5.map((e) => e.targetCats),
      [['kimi']],
    );
    assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length, 1);
  });
});

describe('dispatch-receipt', () => {
  const intent = { requested: 'continue_current', boundParentInvocationId: 'live-parent' };
  // Canonical response + source dispatchRef replace the old adopted-disposition
  // event and secondary receipt. Delivery must never complete business work.
  for (const status of ['completed', 'failed', 'interrupted']) {
    test(
      'one admitted Live response owns its source through terminal and cold Queue hydration: ' + status,
      async (t) => {
        const ledgerStore = new InMemoryQueueLedgerStore();
        const f = await fixture(intent, 'agent', { ledgerStore });
        t.after(f.close);
        assert.equal((await f.read()).statusCode, 200);
        await delivered(f);
        const terminal = await f.store.commitLifecycleResponseTerminal(f.response.id, {
          invocationId: f.auth.invocationId,
          status,
          completedAt: Date.now(),
          content: status === 'completed' ? 'one result' : '',
          reason: 'fixture_' + status,
          extra: f.response.extra,
          mentions: [],
          origin: 'stream',
        });
        assert.equal(terminal.kind, 'applied');
        await settleLifecycleResponseInputs(f.store, terminal.message, f.response.id);
        const input = f.store.getById(f.message.id);
        assert.equal(input.lifecycle.dispatchRefs.length, 1);
        assert.equal(input.lifecycle.dispatchRefs[0].statusMessageId, f.response.id);
        const restarted = new InvocationQueue(ledgerStore);
        await restarted.hydrateFromLedger(f.store);
        assert.deepEqual(
          restarted.list('home', 'owner').map((e) => e.targets),
          [['kimi']],
        );
        await restarted.hydrateFromLedger(f.store);
        assert.deepEqual(
          restarted.list('home', 'owner').map((e) => e.targets),
          [['kimi']],
        );
        assert.equal(
          f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length,
          1,
        );
        assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.from.kind === 'system').length, 0);
      },
    );
  }

  test('lost History admission acknowledgement reads back the original response and never resurrects its delivered target', async (t) => {
    const f = await fixture(intent, 'agent');
    t.after(f.close);
    const commit = f.store.commitLifecycleAppendAdmission.bind(f.store);
    let commits = 0;
    f.store.commitLifecycleAppendAdmission = async (input) => {
      await commit(input);
      commits++;
      throw new Error('fixture acknowledgement lost after commit');
    };
    const failed = await f.read();
    assert.equal(failed.statusCode, 503, failed.body);
    await delivered(f);
    f.store.commitLifecycleAppendAdmission = commit;
    assert.equal((await f.read()).statusCode, 200);
    assert.equal(commits, 1);
    await delivered(f);
    assert.equal(f.store.getByThread('home', 30, 'owner').filter((m) => m.lifecycle?.kind === 'response').length, 1);
  });

  test('unknown History after lost admission reply preserves the exact claim until canonical cold recovery', async (t) => {
    const ledgerStore = new InMemoryQueueLedgerStore();
    const f = await fixture(intent, 'agent', { ledgerStore });
    t.after(f.close);
    const commit = f.store.commitLifecycleAppendAdmission.bind(f.store);
    const read = f.store.getById.bind(f.store);
    let unavailable = false;
    f.store.getById = (id) => {
      if (unavailable) throw new Error('fixture History unavailable');
      return read(id);
    };
    f.store.commitLifecycleAppendAdmission = async (input) => {
      await commit(input);
      unavailable = true;
      throw new Error('fixture acknowledgement lost after commit');
    };
    assert.equal((await f.read()).statusCode, 503);
    assert.equal(read(f.message.id).lifecycle.dispatchRefs[0].statusMessageId, f.response.id);
    assert.equal((await f.queue.getDurableEntry('home', f.entry.id)).status, 'claimed');
    unavailable = false;
    f.store.commitLifecycleAppendAdmission = commit;
    const restarted = new InvocationQueue(ledgerStore);
    await restarted.hydrateFromLedger(f.store);
    assert.deepEqual(
      restarted.list('home', 'owner').map((e) => e.targets),
      [['kimi']],
    );
    assert.equal(read(f.response.id).lifecycle.status, 'processing');
    assert.equal(read(f.message.id).lifecycle.dispatchRefs.length, 1);
  });
});

describe('dispatch-repair-conflict', () => {
  const intent = { requested: 'continue_current', boundParentInvocationId: 'live-parent' };
  // Old event-first repair had two terminal owners. The same conflict protection
  // now belongs to immutable response identity, source dispatchRef and terminal CAS.
  for (const patch of [
    { invocationId: 'other-child' },
    { targetId: 'kimi' },
    { responseMessageId: 'missing-response' },
  ]) {
    test('a later timestamp cannot redirect committed Live input to ' + JSON.stringify(patch), async (t) => {
      const f = await fixture(intent, 'agent');
      t.after(f.close);
      assert.equal((await f.read()).statusCode, 200);
      const before = [structuredClone(f.store.getById(f.message.id)), structuredClone(f.store.getById(f.response.id))];
      const result = await f.store.commitLifecycleAppendAdmission({
        threadId: 'home',
        entryId: f.entry.id,
        inputMessageIds: [f.message.id],
        runs: [
          {
            targetId: 'codex-astra',
            invocationId: f.auth.invocationId,
            responseMessageId: f.response.id,
            dispatchedAt: Date.now() + 1000,
            ...patch,
          },
        ],
      });
      assert.ok(result.kind === 'conflict' || result.kind === 'not_found', JSON.stringify(result));
      assert.deepEqual([f.store.getById(f.message.id), f.store.getById(f.response.id)], before);
      assert.deepEqual((await f.queue.getDurableEntry('home', f.entry.id)).targets, ['kimi']);
    });
  }

  for (const patch of [{ invocationId: 'other-child' }, { status: 'failed' }, { status: 'interrupted' }]) {
    test('terminal recovery cannot replace the original result with ' + JSON.stringify(patch), async (t) => {
      const f = await fixture(intent, 'agent');
      t.after(f.close);
      assert.equal((await f.read()).statusCode, 200);
      const terminal = {
        invocationId: f.auth.invocationId,
        status: 'completed',
        completedAt: Date.now(),
        content: 'original result',
        extra: f.response.extra,
        mentions: [],
        origin: 'stream',
      };
      assert.equal((await f.store.commitLifecycleResponseTerminal(f.response.id, terminal)).kind, 'applied');
      const before = structuredClone(f.store.getById(f.response.id));
      assert.equal(
        (
          await f.store.commitLifecycleResponseTerminal(f.response.id, {
            ...terminal,
            ...patch,
            completedAt: Date.now() + 1000,
            content: 'competing result',
          })
        ).kind,
        'conflict',
      );
      assert.deepEqual(f.store.getById(f.response.id), before);
      assert.equal(f.store.getById(f.message.id).lifecycle.dispatchRefs[0].statusMessageId, f.response.id);
    });
  }
});
