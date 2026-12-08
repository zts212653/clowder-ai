/** #1463 S3: exercise real providers and consumers, without starting an agent CLI. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate, resetDedup } from '../dist/domains/cats/services/frustration/FrustrationDetector.js';
import { InMemoryFrustrationIssueStore } from '../dist/domains/cats/services/stores/memory/InMemoryFrustrationIssueStore.js';
import { buildCliNotFoundDiagnostic } from '../dist/utils/cli-diagnostics.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

const missing = [
  { command: 'claude', pluginId: 'official.agent-claude-code', contributionId: 'claude-code' },
  { command: 'codex', pluginId: 'official.agent-codex', contributionId: 'codex' },
  { command: 'agy', pluginId: 'official.agent-agy', contributionId: 'agy' },
];

function isolateMissingClis(t) {
  const root = mkdtempSync(join(tmpdir(), 'issue1463-provider-'));
  const keys = ['HOME', 'USERPROFILE', 'PATH', 'Path', 'APPDATA', 'LOCALAPPDATA'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const { command } of missing) invalidateCliCommand(command);
    rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.PATH =
    process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : '/usr/bin:/bin';
  process.env.Path = process.env.PATH;
  process.env.APPDATA = join(root, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = join(root, 'AppData', 'Local');
  for (const { command } of missing) {
    invalidateCliCommand(command);
    assert.equal(resolveCliCommand(command), null, `fixture must have no ${command}`);
  }
}

async function assertAutoIssueBoundary(diagnostic) {
  resetDedup();
  const store = new InMemoryFrustrationIssueStore();
  const messages = [];
  const broadcasts = [];
  const deps = {
    frustrationIssueStore: store,
    messageStore: {
      getByThread: () => [],
      append: (message) => {
        messages.push(message);
        return { ...message, id: 'fixture' };
      },
    },
    socketManager: { broadcastToRoom: (...args) => broadcasts.push(args) },
  };
  const context = { userId: 'fixture-user', catId: 'codex' };
  const missing = await evaluate(
    {
      ...context,
      threadId: 'issue1463-missing',
      signal: { type: 'cli_error', diagnostics: diagnostic },
    },
    deps,
  );
  assert.equal(missing, null);
  assert.deepEqual(await store.listByThread('issue1463-missing'), []);
  assert.deepEqual(messages, []);
  assert.deepEqual(broadcasts, []);
  const spawned = await evaluate(
    {
      ...context,
      threadId: 'issue1463-spawn',
      signal: {
        type: 'cli_error',
        diagnostics: {
          reasonCode: 'spawn_failed',
          publicSummary: 'fixture spawn failure',
          publicHint: 'fixture only',
          debugRef: { command: 'codex', signal: null },
        },
      },
    },
    deps,
  );
  assert.ok(spawned, 'actual spawn failure must retain its issue semantics');
  assert.equal((await store.listByThread('issue1463-spawn')).length, 1);
  assert.equal(messages.length, 1);
}

test('the official Claude, Codex and AGY adapters detect an absent CLI', async (t) => {
  isolateMissingClis(t);
  const { runtime, registry } = await setupBundledOfficialAgentRuntime(
    t,
    missing.map(({ pluginId }) => pluginId),
  );
  for (const { command, pluginId, contributionId } of missing) {
    const ref = { pluginId, contributionId };
    assert.equal(registry.has(ref), true, command);
    const result = await runtime.agentAdaptersV2.detect(ref, t.signal);
    assert.equal(result.status, 'not-installed', JSON.stringify({ command, result }));
    assert.equal(result.exitCode, undefined);
    assert.equal(result.safeExcerpt, undefined);
  }
});

test('a missing CLI diagnostic does not open a frustration issue', async () => {
  await assertAutoIssueBoundary(buildCliNotFoundDiagnostic('kimi'));
});
