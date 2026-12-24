import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { StaleServiceSourceConflict } from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { configuredAcpMemberForAdmission, scriptedAcpMember } from '../helpers/configured-acp-member.js';

// A member whose startup or account changed must not compact. The compact leases
// the same session pool as a turn, so it passes the same currentness check before
// it touches the wire, again once it owns the lease, and again before a spawn.
const staleMember = () => {
  let current = true;
  return {
    get stale() {
      return !current;
    },
    set stale(value) {
      current = !value;
    },
    assertCurrent() {
      if (!current) throw new StaleServiceSourceConflict('ACP startup changed; refresh this member before admission.');
    },
  };
};
const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const mcodeWire = (calls, hooks = {}) => ({
  isAlive: true,
  isCwdIntact: true,
  async initialize() {
    calls.push('initialize');
    await hooks.initialize?.();
  },
  async close() {},
  async loadSession(id) {
    calls.push('loadSession');
    return { sessionId: id };
  },
  async *promptStream(id, prompt) {
    calls.push(prompt);
    yield {
      sessionId: id,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Compaction completed.\nMessages: 10 → 2' },
      },
    };
    return 'end_turn';
  },
  cancelSession() {},
});
const config = { id: 'mcode-test', clientId: 'acp', defaultModel: 'fixture', mcpSupport: false };
const request = { sessionId: 'native', invocationId: 'control', timeoutMs: 5000 };
const readTrace = async (file) => (await readFile(file, 'utf8')).split('\n').filter(Boolean);

test('a stale ACP member is refused before a native compact reaches the wire', { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mcode-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The launch must look like the official Node-pinned MiniMax Code entry.
  const entry = join(root, 'node_modules', '@minimax-ai', 'code', 'cli.js');
  await mkdir(join(entry, '..'), { recursive: true });
  await copyFile(fileURLToPath(new URL('./helpers/mcode-wire-fixture.mjs', import.meta.url)), entry);
  const trace = join(root, 'wire.trace');
  await writeFile(trace, '');
  const acpConfig = {
    command: 'node',
    startupArgs: [entry, 'acp', '--trace', trace],
    supportsMultiplexing: true,
    bootstrapRoot: join(root, 'bootstrap'),
    pool: { maxLiveProcesses: 1 },
  };
  let live = acpConfig;
  const input = {
    projectRoot: root,
    config: { id: 'mcode-m3', clientId: 'acp', defaultModel: 'fixture', mcpSupport: false },
    model: '',
    acpConfig,
    readCurrentAcpConfig: () => live,
  };
  const member = configuredAcpMemberForAdmission(t, input);
  const compact = () => member.service.requestNativeCompaction(request);
  // Control: the current member reaches the wire and its compact is observed.
  const observed = await compact();
  assert.equal(observed.runtimeSessionId, 'native');
  assert.deepEqual(await readTrace(trace), ['initialize', 'loadSession', '/compact']);

  live = { ...acpConfig, startupArgs: [...acpConfig.startupArgs, '--revised'] };
  assert.equal(member.matches({ ...input, acpConfig: live }), false, 'the fixture must be stale');
  await assert.rejects(compact(), StaleServiceSourceConflict);
  assert.deepEqual(
    await readTrace(trace),
    ['initialize', 'loadSession', '/compact'],
    'a stale member must not touch the wire',
  );
  assert.equal(member.getMetrics().activeLeaseCount, 0);
});

test('a member that goes stale while the compact waits for its carrier is refused before the session is touched', async () => {
  const calls = [];
  const started = gate();
  const release = gate();
  const member = staleMember();
  const service = scriptedAcpMember({
    config,
    client: mcodeWire(calls, {
      initialize: async () => {
        started.resolve();
        await release.promise;
      },
    }),
    projectRoot: '/tmp',
    nativeCompaction: true,
    assertCurrent: member.assertCurrent,
  });
  try {
    const pending = service.requestNativeCompaction(request);
    await started.promise;
    member.stale = true;
    release.resolve();
    await assert.rejects(pending, StaleServiceSourceConflict);
    // The start this compact already owned may finish; the session may not be touched.
    assert.deepEqual(calls, ['initialize']);
    assert.equal(service.getMetrics().activeLeaseCount, 0);
  } finally {
    release.resolve();
    await service.stop();
  }
});

test('a member that goes stale while the compact waits for a predecessor never spawns a carrier', async () => {
  const calls = [];
  const retired = gate();
  const member = staleMember();
  const service = scriptedAcpMember({
    config,
    client: mcodeWire(calls),
    projectRoot: '/tmp',
    nativeCompaction: true,
    assertCurrent: member.assertCurrent,
    predecessor: retired.promise,
  });
  try {
    const pending = service.requestNativeCompaction(request);
    await new Promise(setImmediate);
    member.stale = true;
    retired.resolve();
    await assert.rejects(pending, StaleServiceSourceConflict);
    assert.deepEqual(calls, [], 'a stale member must not spawn with its old launch');
    assert.equal(service.getMetrics().liveProcessCount, 0);
    assert.equal(service.getMetrics().activeLeaseCount, 0);
  } finally {
    retired.resolve();
    await service.stop();
  }
});
