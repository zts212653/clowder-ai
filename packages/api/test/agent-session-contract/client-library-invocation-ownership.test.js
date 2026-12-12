import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import {
  invokeSingleCat,
  prepareInvocationExecutionBinding,
} from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

function protocol(t, beforeClose) {
  const state = { launches: 0, closes: 0 };
  t.mock.method(AcpClient.prototype, 'initialize', async () => {
    state.launches++;
    return {};
  });
  t.mock.method(AcpClient.prototype, 'newSession', async () => ({ sessionId: 'pinned-session' }));
  t.mock.method(AcpClient.prototype, 'hasPromptFinalResponse', () => true);
  t.mock.method(AcpClient.prototype, 'isSessionSafeForReuse', () => true);
  t.mock.method(AcpClient.prototype, 'promptStream', async function* () {
    yield {
      sessionId: 'pinned-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pinned old generation' } },
    };
    return 'end_turn';
  });
  t.mock.method(AcpClient.prototype, 'close', async () => {
    await beforeClose?.();
    state.closes++;
  });
  return state;
}
function declareMemberClient(t, clientId) {
  const all = catRegistry.getAllConfigs();
  catRegistry.reset();
  Object.entries(all).forEach(([id, config]) =>
    catRegistry.register(id, {
      ...config,
      ...(id === 'codex'
        ? {
            clientId,
            configurationSource: 'native_tool',
            accountRef: undefined,
            mcpSupport: false,
            defaultModel: 'fixture',
          }
        : {}),
    }),
  );
  t.after(() => {
    catRegistry.reset();
    Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
  });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'home-invocation-pin-'));
  const mode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  t.after(() => {
    if (mode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = mode;
    return rm(root, { recursive: true, force: true });
  });
  const create = (startupArgs = []) =>
    configuredAcpMemberForAdmission(t, {
      projectRoot: root,
      config: { id: 'codex', clientId: 'acp', configurationSource: 'native_tool', defaultModel: '', mcpSupport: false },
      model: '',
      acpConfig: { startupArgs },
    });
  const agents = new AgentRegistry();
  const member = create();
  const service = member.service;
  agents.register('codex', service);
  return { root, create, agents, service, member };
}

for (const replacement of [false, true]) {
  test(`Host pin before first iterator survives ${replacement ? 'changed-signature replacement' : 'registry reset'}`, async (t) => {
    const h = await fixture(t);
    const client = protocol(t);
    const view = h.service.forInvocation?.() ?? h.service;
    assert.notEqual(view, h.service, 'factory must expose a pinned generation view');
    assert.equal(view.forInvocation(), view, 'route and invocation repeated pins are idempotent');
    assert.deepEqual(view.contextCapability(), h.service.contextCapability());
    let nextMember;
    if (replacement)
      await h.agents.refresh(async () => {
        nextMember = h.create(['changed']);
        nextMember.deferAcquireUntil(h.member.retire());
        h.agents.register('codex', nextMember.service);
      });
    else await h.agents.reset();
    assert.equal(client.launches, 0, 'Host admission pin precedes process acquire');
    const messages = [];
    for await (const message of view.invoke('hello', { workingDirectory: h.root })) messages.push(message);
    assert.equal(
      messages.some((message) => message.type === 'error'),
      false,
      messages.find((message) => message.type === 'error')?.error,
    );
    assert.ok(messages.some((message) => message.type === 'text' && message.content === 'pinned old generation'));
    assert.equal(client.launches, 1);
    assert.equal(h.member.getMetrics().liveProcessCount, 0);
    assert.equal(client.closes, 1);
    if (nextMember) assert.equal(h.agents.get('codex'), nextMember.service);
    await h.agents.reset();
  });
}

test('independent preflight pins keep the pool until each releases and explicit release is idempotent', async (t) => {
  const h = await fixture(t);
  const first = h.service.forInvocation?.() ?? h.service;
  const second = h.service.forInvocation?.() ?? h.service;
  await h.agents.reset();
  let retired = false;
  const retirement = h.member.retire().then(() => {
    retired = true;
  });
  await first.releaseInvocation?.();
  await first.releaseInvocation?.();
  assert.equal(retired, false);
  await second.releaseInvocation?.();
  await retirement;
  assert.equal(retired, true);
});

test('returning a pinned iterator before its first next releases without launching', async (t) => {
  const h = await fixture(t);
  const client = protocol(t);
  const view = h.service.forInvocation?.() ?? h.service;
  const iterator = view.invoke('never launch', { workingDirectory: h.root })[Symbol.asyncIterator]();
  await h.agents.reset();
  await iterator.return();
  assert.equal(client.launches, 0);
  await h.member.retire();
});

test('actual invokeSingleCat policy refusal releases a preflight pin before any provider iterator', async (t) => {
  declareMemberClient(t, 'acp');
  const h = await fixture(t);
  const view = h.service.forInvocation?.() ?? h.service;
  await h.agents.reset();
  await assert.rejects(async () => {
    for await (const _ of invokeSingleCat(
      {},
      {
        catId: 'codex',
        userId: 'owner',
        threadId: 'pin-policy',
        prompt: 'hello',
        service: view,
        toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
      },
    )) {
    }
  }, /read.only|policy/i);
  await h.member.retire();
});

test('the production ACP factory identity rejects a stale member client before invocation', async (t) => {
  declareMemberClient(t, 'openai');
  const h = await fixture(t);
  await assert.rejects(
    prepareInvocationExecutionBinding(
      { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
      { catId: 'codex', threadId: 'factory-identity', userId: 'owner', service: h.service },
    ),
    (error) => error.statusCode === 409 && /execution_client_changed/.test(error.message),
  );
  await h.agents.reset();
});

test('a refreshed member can prepare immediately but acquires after the old turn and OS exit', async (t) => {
  const h = await fixture(t);
  const closing = Promise.withResolvers();
  const mayExit = Promise.withResolvers();
  const native = protocol(t, async () => {
    closing.resolve();
    await mayExit.promise;
  });
  const previous = h.service.invoke('previous')[Symbol.asyncIterator]();
  const initial = (await previous.next()).value;
  assert.equal(initial.type, 'session_init', JSON.stringify(initial));
  let successor;
  let next;
  let previousOutput;
  try {
    await h.agents.refresh(async () => {
      successor = h.create(['next-config']);
      successor.deferAcquireUntil(h.member.retire());
      h.agents.register('codex', successor.service);
    });
    assert.equal(h.agents.get('codex'), successor.service);
    next = Array.fromAsync(successor.service.invoke('successor'));
    void next.catch(() => {});
    await setImmediate();
    assert.equal(native.launches, 1);
    previousOutput = Array.fromAsync(previous);
    void previousOutput.catch(() => {});
    await closing.promise;
    assert.equal(native.launches, 1, 'requesting close is not native retirement');
    mayExit.resolve();
    assert.equal((await previousOutput).at(-1).type, 'done');
    assert.equal((await next).at(-1).type, 'done');
    assert.equal(native.launches, 2);
    assert.equal(native.closes, 1);
  } finally {
    mayExit.resolve();
    await previous.return();
    await previousOutput?.catch(() => {});
    await next?.catch(() => {});
    await h.agents.reset();
  }
});
