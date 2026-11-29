import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { CodexAgentService } from '../dist/domains/cats/services/agents/providers/CodexAgentService.js';
import { watcherPanelToolPolicy } from '../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { createMockArchive } from './helpers/provider-archive-test-helpers.js';
import { MEMBER, memberWorld } from './helpers/watcher-member-world.js';

class Wire {
  values = [];
  closed = false;
  wake;
  constructor(latestInput, recoveredInput) {
    this.latestInput = latestInput;
    this.recoveredInput = recoveredInput;
  }
  async *read() {
    while (!this.closed || this.values.length) {
      if (this.values.length) yield this.values.shift();
      else
        await new Promise((done) => {
          this.wake = done;
        });
    }
  }
  push(value) {
    this.values.push(value);
    this.wake?.();
  }
  async write(message) {
    if (message.id === undefined) return;
    const result =
      {
        'config/read': { config: { mcp_servers: {} } },
        'thread/turns/list': { data: [], nextCursor: null },
        'configRequirements/read': { requirements: null },
        'account/read': { account: { type: 'chatgpt' } },
        'thread/start': { thread: { id: 'native', turns: [] } },
        'turn/start': { turn: { id: 'first', status: 'inProgress' } },
      }[message.method] ?? {};
    this.push({ id: message.id, result });
    if (message.method === 'turn/start') {
      this.push({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'native',
          turnId: 'first',
          tokenUsage: {
            total: { inputTokens: 1000000, outputTokens: 100, cachedInputTokens: 500000 },
            last: { inputTokens: 160000, outputTokens: 10, cachedInputTokens: 80000 },
          },
        },
      });
      this.push({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'native',
          turnId: 'first',
          tokenUsage: {
            total: { inputTokens: 1050000, outputTokens: 102, cachedInputTokens: 520000 },
            last: {
              ...(this.latestInput === undefined ? {} : { inputTokens: this.latestInput }),
              outputTokens: 2,
              cachedInputTokens: 20000,
            },
          },
        },
      });
      if (this.recoveredInput !== undefined)
        this.push({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'native',
            turnId: 'first',
            tokenUsage: {
              total: { inputTokens: 1100000, outputTokens: 104, cachedInputTokens: 540000 },
              last: { inputTokens: this.recoveredInput, outputTokens: 2, cachedInputTokens: 20000 },
            },
          },
        });
      this.push({
        method: 'turn/completed',
        params: { threadId: 'native', turn: { id: 'first', status: 'completed' } },
      });
    }
  }
  async close() {
    this.closed = true;
    this.wake?.();
  }
}

async function scenario(t, latestInput, recoveredInput) {
  const root = mkdtempSync(join(tmpdir(), 'f335-7407-terra-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const credentialFile = join(root, 'credentials.json');
  writeFileSync(credentialFile, JSON.stringify({ invocationId: 'fixture', callbackToken: 'fixture' }));
  const service = new CodexAgentService({
    catId: 'codex',
    model: 'gpt-5.3-codex',
    carrierMode: 'app_server',
    cliCommand: process.execPath,
    rawArchive: createMockArchive(),
    l0CompilerFn: async () => 'Synthetic',
  });
  const events = await Array.fromAsync(
    service.invoke('No model', {
      invocationId: 'fixture',
      workingDirectory: root,
      toolExecutionPolicy: watcherPanelToolPolicy(),
      callbackEnv: {
        CAT_CAFE_CAT_ID: 'codex',
        CAT_CAFE_API_URL: 'http://127.0.0.1:9',
        CAT_CAFE_INVOCATION_ID: 'fixture',
        CAT_CAFE_CALLBACK_TOKEN: 'fixture',
        CAT_CAFE_CREDENTIAL_FILE: credentialFile,
        CAT_CAFE_MCP_TRANSPORT: 'shared',
      },
      frozenCodexMcpInput: {
        available: true,
        resolved: true,
        allowedWorkspaceDirs: root,
        servers: ['collab', 'memory', 'audio'].map((family) => ({
          name: `cat-cafe-${family}`,
          enabled: true,
          catCafe: true,
          plugin: false,
          source: 'cat-cafe',
          command: process.execPath,
          args: [resolve(`../mcp-server/dist/${family}.js`)],
        })),
      },
      agentCarrierSessionFactory: async () => new Wire(latestInput, recoveredInput),
    }),
  );
  assert.deepEqual(
    events.filter((event) => event.type === 'error'),
    [],
  );
  const done = events.find((event) => event.type === 'done');
  const f = await memberWorld();
  f.service.invoke = async function* () {
    yield* events;
  };
  const first = await f.run();
  const execution = await f.executions.get(first.invocationId);
  assert.equal(
    execution.watcherUsage.inputTokens,
    recoveredInput === undefined ? 210000 : 260000,
    'context invalidation never discards actual billed input',
  );
  const saved = await f.sessions.get(first.sessionId);
  const persistedLast = saved.lastUsage?.lastTurnInputTokens;
  f.service.invoke = async function* (_prompt, options) {
    f.invocations.push({ options });
    yield {
      type: 'session_init',
      catId: MEMBER,
      sessionId: options.sessionId ?? 'fresh-native',
      timestamp: Date.now(),
    };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };
  const second = await f.run({
    previous: {
      cutoffAt: f.source.responseSettlement.settledAt,
      settledReplyIds: [],
      sessionId: first.sessionId,
      contextInputTokens: first.contextInputTokens,
    },
    sealing: {
      studyId: 'test',
      controlRevision: 1,
      group: 'sealing',
      thresholdTokens: 150000,
      admittedAt: Date.now(),
      endsAt: Date.now() + 60000,
    },
  });
  console.log(
    JSON.stringify({
      providerDoneLast: done?.metadata?.usage?.lastTurnInputTokens,
      persistedLast,
      firstSession: first.sessionId,
      secondSession: second.sessionId,
      sealingReset: second.sealingReset,
    }),
  );
  return { persistedLast, first, second, providerLast: done?.metadata?.usage?.lastTurnInputTokens };
}

test('a later native usage observation lacking last input cannot reuse an older fullness to seal', async (t) => {
  const { persistedLast, first, second, providerLast } = await scenario(t, undefined);
  assert.equal(providerLast, undefined);
  assert.equal(first.contextInputTokens, null);
  assert.equal(
    persistedLast,
    undefined,
    'the latest actual input is unknown after the second observation omits last.inputTokens',
  );
  assert.equal(second.sessionId, first.sessionId, 'unknown latest fullness must not trigger sealing');
});

test('a later known 50k last input keeps the same watcher session', async (t) => {
  const { persistedLast, first, second } = await scenario(t, 50000);
  assert.equal(persistedLast, 50000);
  assert.equal(second.sessionId, first.sessionId);
});

test('a later proved native input restores fullness after an explicit unknown without losing billing', async (t) => {
  const result = await scenario(t, undefined, 40000);
  assert.equal(result.providerLast, 40000);
  assert.equal(result.persistedLast, 40000);
  assert.equal(result.first.contextInputTokens, 40000);
  assert.equal(result.second.sessionId, result.first.sessionId);
});
