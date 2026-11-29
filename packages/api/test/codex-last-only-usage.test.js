import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { CodexAgentService } from '../dist/domains/cats/services/agents/providers/CodexAgentService.js';
import { watcherPanelToolPolicy } from '../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { watcherDailyRows } from '../dist/domains/concierge/watcher/watcher-daily.js';
import { createMockArchive } from './helpers/provider-archive-test-helpers.js';
import { memberWorld } from './helpers/watcher-member-world.js';

class Wire {
  values = [];
  closed = false;
  wake;
  constructor(repeats, failed, cache) {
    this.repeats = repeats;
    this.failed = failed;
    this.cache = cache;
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
      for (let i = 0; i < this.repeats; i++)
        this.push({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'native',
            turnId: 'first',
            tokenUsage: {
              last: {
                inputTokens: 1500,
                outputTokens: 60,
                ...(this.cache === undefined ? {} : { cachedInputTokens: this.cache }),
              },
            },
          },
        });
      this.push({
        method: 'turn/completed',
        params: {
          threadId: 'native',
          turn: {
            id: 'first',
            status: this.failed ? 'failed' : 'completed',
            ...(this.failed ? { error: { message: 'synthetic tail failure' } } : {}),
          },
        },
      });
    }
  }
  async close() {
    this.closed = true;
    this.wake?.();
  }
}

for (const [policy, repeats, failed, cache] of [
  [true, 1, false],
  [true, 3, false],
  [true, 3, true],
  [false, 3, false],
  [false, 3, true],
  [true, 3, false, 1000],
]) {
  test(`last-only usage: ${policy ? 'Panel' : 'ordinary'}, ${repeats} notifications, ${failed ? 'failed tail' : 'complete'}, cache=${cache ?? 'unknown'}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'f335-last-only-'));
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
      contextSnapshotResolver: async () => null,
    });
    const events = await Array.fromAsync(
      service.invoke('No model', {
        invocationId: 'fixture',
        workingDirectory: root,
        ...(policy ? { toolExecutionPolicy: watcherPanelToolPolicy() } : {}),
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
        agentCarrierSessionFactory: async () => new Wire(repeats, failed, cache),
      }),
    );
    const done = events.filter((event) => event.type === 'done');
    assert.equal(done.length, 1);
    assert.equal(
      done[0].metadata.usage.lastTurnInputTokens,
      1500,
      'native context does not require a rollout resolver or successful completion',
    );
    assert.equal(done[0].metadata.usage.costUsd, undefined, 'partial counters cannot be priced as a complete bill');
    assert.equal(
      events.filter((event) => event.usageObservation).length,
      1,
      'repeated last values are one proven lower bound',
    );
    const world = await memberWorld();
    world.service.invoke = async function* () {
      yield* events;
    };
    const result = await world.run();
    assert.equal(result.status, failed ? 'failed' : 'quiet');
    const execution = await world.executions.get(result.invocationId);
    const [daily] = watcherDailyRows([execution]);
    assert.equal(daily.knownTotals.inputTokens, 1500);
    assert.equal(daily.knownTotals.outputTokens, 60);
    assert.equal(daily.inputTokens, null);
    assert.equal(daily.outputTokens, null);
    assert.equal(daily.knownTotals.cacheReadTokens, cache ?? null);
    assert.equal(daily.cacheReadTokens, null);
  });
}
