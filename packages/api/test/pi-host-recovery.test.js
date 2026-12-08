import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpAgentService } from '../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import { AcpSessionBindingError } from '../dist/domains/cats/services/agents/providers/acp/active-session-cache.js';
import { PiRpcProcess } from '../dist/domains/cats/services/agents/providers/pi/pi-rpc-process.js';
import { piSessionLaunch } from '../dist/domains/cats/services/agents/providers/pi/pi-session-launch.js';
import { PiSessionStore } from '../dist/domains/cats/services/agents/providers/pi/pi-session-store.js';

const relay = fileURLToPath(new URL('./helpers/pi-bridge-test-relay.mjs', import.meta.url));
async function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'pi-host-recovery-'));
  const clients = [];
  const make = (args = [relay, root]) => {
    const client = new AcpClient({ command: process.execPath, args, cwd: root });
    clients.push(client);
    return client;
  };
  try {
    await run({ root, make });
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
const collect = async (service, prompt, options) => {
  const messages = [];
  for await (const message of service.invoke(prompt, options)) messages.push(message);
  return messages;
};
const serviceFor = (client, root, extra = {}) =>
  new AcpAgentService({
    catId: 'pi-recovery-test',
    projectRoot: root,
    mcpSupport: false,
    ...extra,
    providerName: 'Pi',
    poolKey: {},
    pool: {
      async acquire() {
        return { client, release() {} };
      },
    },
  });

test('real ACP Host replaces a rejected Pi native binding instead of welding the thread', () =>
  fixture(async ({ root, make }) => {
    const client = make();
    await client.initialize();
    await assert.rejects(client.loadSession('old-native-id', root, []), AcpSessionBindingError);
    const messages = await collect(serviceFor(client, root), 'continue', {
      workingDirectory: root,
      sessionId: 'old-native-id',
    });
    // A stale native binding is recoverable: no terminal error, and the replacement
    // session id is published BEFORE any prompt, so the Host reseals and rebinds.
    assert.equal(
      messages.find((m) => m.type === 'error'),
      undefined,
    );
    const init = messages.find((m) => m.type === 'session_init');
    assert.ok(init, 'the replacement session is announced');
    assert.notEqual(init.sessionId, 'old-native-id');
    assert.match(init.sessionId, /^clowder-pi-v1-[0-9a-f-]{36}$/);
    // The replacement is announced as a rollover, not as a silent fresh start.
    const rollover = messages.find(
      (m) => m.type === 'system_info' && m.content?.includes('session_rollover_lifecycle'),
    );
    assert.ok(rollover, 'a rollover lifecycle notice is emitted');
    assert.deepEqual(
      { v: JSON.parse(rollover.content).v, reason: JSON.parse(rollover.content).reason },
      { v: 1, reason: 'resume_rejected' },
    );
    assert.equal(rollover.semanticEvent?.category, 'warning');
    assert.match(rollover.semanticEvent.message, /旧历史已保留/);
    // A replacement session starts empty and only replays the system prompt: promising that the
    // conversation "continues with the old history" would be the flaw this fix exists to remove.
    assert.doesNotMatch(rollover.semanticEvent.message, /带上历史/);
    // Announce after the commit, never before it: the Host's session_init handler is what
    // seals + rebinds, and it can throw. Pre-announcing would claim success prematurely.
    assert.equal(JSON.parse(rollover.content).status, 'succeeded');
    assert.ok(
      messages.indexOf(rollover) > messages.indexOf(init),
      'rollover notice follows the replacement session_init (and its commit)',
    );
    // The cause is named from the carrier's structured reason, not guessed from -32004.
    assert.match(rollover.semanticEvent.message, /工作目录或 MCP 配置|原生历史已无法打开/);
    assert.equal(existsSync(join(root, 'seen-history.json')), true, 'the replacement prompt reaches native Pi');
  }));

test('real ACP Host classifies empty turns, recovers final text, accepts tool-only and keeps RPC errors', () =>
  fixture(async ({ root, make }) => {
    const client = make();
    await client.initialize();
    const service = serviceFor(client, root);
    for (const prompt of ['empty', 'empty-string', 'thinking-only']) {
      const messages = await collect(service, prompt, { workingDirectory: root });
      assert.equal(messages.find((m) => m.type === 'error')?.errorCode, 'empty_response');
    }
    for (const prompt of ['empty-delta-final', 'tool-only']) {
      const messages = await collect(service, prompt, { workingDirectory: root });
      assert.equal(
        messages.some((m) => m.type === 'error'),
        false,
      );
      if (prompt === 'empty-delta-final')
        assert.ok(messages.some((m) => m.type === 'text' && /Recovered final text/.test(m.content)));
    }
    const rejected = await collect(service, 'rejected', { workingDirectory: root });
    const failure = rejected.find((m) => m.type === 'error');
    assert.equal(failure.errorCode, 'prompt_failure');
    assert.match(failure.error, /model is unavailable/);
    assert.doesNotMatch(failure.error, /secret-fixture-token/);
  }));

test('actual ACP pool evicts the bridge and restores the same Pi history in a new process', () =>
  fixture(async ({ root, make }) => {
    const pool = new AcpProcessPool(
      { maxLiveProcesses: 1, idleTtlMs: 30, healthCheckIntervalMs: 30000 },
      { command: process.execPath, startupArgs: [relay, root], supportsMultiplexing: true },
      make,
    );
    const key = { projectPath: root, providerProfile: 'pi-test' };
    try {
      const first = await pool.acquire(key);
      const id = (await first.client.newSession(root, [])).sessionId;
      await first.client.promptCollect(id, 'remember CEDAR1704');
      pool.rememberSession(key, id, first);
      const pid = first.client.pid;
      first.release();
      const until = Date.now() + 4000;
      while (first.client.isAlive && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      assert.equal(first.client.isAlive, false, 'the real idle timer evicted the previous bridge');
      const second = await pool.acquire(key, { sessionId: id });
      assert.notEqual(second.client.pid, pid);
      const loaded = await second.client.loadSession(id, root, []);
      assert.equal(loaded.sessionId, id);
      await second.client.promptCollect(id, 'recall');
      assert.match(JSON.parse(readFileSync(join(root, 'seen-history.json'), 'utf8')).previous, /CEDAR1704/);
      second.release();
    } finally {
      await pool.closeAll();
    }
  }));

test('a native writer without bridge state blocks recovery until the actual writer exits', () =>
  fixture(async ({ root, make }) => {
    const first = make();
    await first.initialize();
    const id = (await first.newSession(root, [])).sessionId;
    await first.promptCollect(id, 'persist');
    await first.close();
    const slot = new PiSessionStore({ root, scope: 'd'.repeat(64) }).load(id, root, []);
    const fake = fileURLToPath(new URL('./helpers/pi-rpc-fixture.mjs', import.meta.url));
    const launch = piSessionLaunch(
      process.execPath,
      [fake, root, '--mode', 'rpc', '--session', slot.file, '--session-dir', slot.directory],
      slot,
    );
    // A real production runner held outside every Bridge Map models a surviving/orphaned writer.
    const native = new PiRpcProcess(launch.command, launch.args, root);
    try {
      assert.equal((await native.request('get_state')).sessionId, id);
      const second = make();
      await second.initialize();
      await assert.rejects(second.loadSession(id, root, []), /写者|占用/);
      await native.close();
      assert.equal((await second.loadSession(id, root, [])).sessionId, id);
    } finally {
      await native.close();
    }
  }));

test('an unclassified -32004 is never guessed into a binding drift', () =>
  fixture(async ({ root, make }) => {
    const client = make([relay, root, 'legacy-binding-code']);
    await client.initialize();
    // A bridge that predates structured reasons cannot say why it refused. Treating the
    // bare code as drift would resurrect the fail-open the classification exists to close.
    await assert.rejects(client.loadSession('old-native-id', root, []), (err) => {
      assert.equal(err.name, 'AcpProtocolError');
      assert.equal(err.code, -32004);
      return true;
    });
  }));

test('a changed MCP set reseals the old Pi session and next turn resumes the replacement', () =>
  fixture(async ({ root, make }) => {
    const client = make();
    await client.initialize();
    const service = serviceFor(client, root);
    const first = await collect(service, 'remember CEDAR1704', { workingDirectory: root });
    const firstId = first.find((m) => m.type === 'session_init')?.sessionId;
    assert.ok(firstId, 'first turn creates a native session');
    const firstHistory = join(root, 'seen-history.json');
    assert.equal(existsSync(firstHistory), true);
    const slot = new PiSessionStore({ root, scope: 'd'.repeat(64) }).load(firstId, root, []);
    const before = readFileSync(slot.file, 'utf8');

    // The MCP set changed since the session was created: the persisted binding no
    // longer matches. Recovering must not rewrite the old history file.
    const changedServers = [{ name: 'fixture-server', command: process.execPath, args: ['-e', ''], env: [] }];
    const changedService = serviceFor(client, root, { mcpSupport: true, mcpServers: changedServers });
    const second = await collect(changedService, 'recall', {
      workingDirectory: root,
      sessionId: firstId,
    });
    assert.equal(
      second.find((m) => m.type === 'error'),
      undefined,
    );
    const replacementId = second.find((m) => m.type === 'session_init')?.sessionId;
    assert.ok(replacementId);
    assert.notEqual(replacementId, firstId);
    assert.ok(
      second.some((m) => m.type === 'system_info' && m.content?.includes('"reason":"resume_rejected"')),
      'the rollover is announced',
    );
    assert.equal(readFileSync(slot.file, 'utf8'), before, 'the replaced native history is byte-identical');

    // The Host now owns the replacement id: resuming it with the same MCP set succeeds.
    const third = await collect(changedService, 'third', {
      workingDirectory: root,
      sessionId: replacementId,
    });
    assert.equal(
      third.some((m) => m.type === 'system_info' && m.content?.includes('session_rollover_lifecycle')),
      false,
      'no further rollover once the binding matches',
    );
    assert.equal(third.find((m) => m.type === 'session_init')?.sessionId, replacementId);
  }));

test('unusable Pi history is announced with its own cause, not blamed on the MCP set', () =>
  fixture(async ({ root, make }) => {
    const client = make();
    await client.initialize();
    const service = serviceFor(client, root);
    const first = await collect(service, 'write history', { workingDirectory: root });
    const id = first.find((m) => m.type === 'session_init')?.sessionId;
    assert.ok(id);
    await client.close();

    // Two candidate histories: the store refuses to pick one, and says so. The Host must
    // still not weld the thread, but the notice may not claim the binding drifted.
    const slot = new PiSessionStore({ root, scope: 'd'.repeat(64) }).load(id, root, []);
    for (const name of ['second.jsonl', 'third.jsonl']) writeFileSync(join(slot.directory, name), '');

    const revived = make();
    await revived.initialize();
    const second = await collect(serviceFor(revived, root), 'next', { workingDirectory: root, sessionId: id });
    assert.equal(
      second.find((m) => m.type === 'error'),
      undefined,
    );
    const replacement = second.find((m) => m.type === 'session_init');
    assert.notEqual(replacement?.sessionId, id);
    const notice = second.find((m) => m.type === 'system_info' && m.content?.includes('session_rollover_lifecycle'));
    assert.ok(notice);
    assert.equal(JSON.parse(notice.content).reason, 'resume_rejected');
    assert.match(notice.semanticEvent.message, /原生历史已无法打开/);
    assert.doesNotMatch(notice.semanticEvent.message, /工作目录或 MCP 配置/);
  }));
