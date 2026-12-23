// The cause a cancelled ACP turn carries comes from the caller's own abort reason.
//
// The session layer's abort callback also fires for the member output timeout, preemption, the
// provider's own cancel/release actions and a consumer that returns early. Only the Host-recorded
// operator reasons leave the session resumable by id; everything else keeps the sealed rebuild.
// Runs the real bridge, provider, lease pool and AcpClient against the isolated codeagent mock.
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { createAcpStdioSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-session-provider.js';

const MOCK = fileURLToPath(new URL('../fixtures/codeagent-mock.mjs', import.meta.url));
// The self-describing replay header a sealed rebuild requires before any model call.
const REBUILD_REPLAY = '/rebuild-replay v1 messages=1 tokens=8 truncated=false\nuser: prior fixture message';

for (const [label, abortWith, resumable] of [
  ['an operator cancel', () => 'user_cancel', true],
  ['an operator cancel-all', () => 'cancel_all', true],
  ['the member output timeout', () => 'timeout', false],
  ['preemption', () => 'preempted', false],
  ['an abort without a recorded reason', () => undefined, false],
  ['a consumer that returns early', null, false],
]) {
  test(`${label} ${resumable ? 'leaves' : 'keeps'} the session ${resumable ? 'resumable' : 'sealed'}`, async (t) => {
    const root = await mkdtemp(`${tmpdir()}/acp-cancel-cause-`);
    const lifetime = new AbortController();
    const controller = new AbortController();
    const clients = [];
    const leases = createAcpStdioLeases({
      maxProcesses: 1,
      multiplex: false,
      idleTtlMs: 60_000,
      lifetime: lifetime.signal,
      createClient() {
        const client = new AcpClient({
          command: process.execPath,
          args: [MOCK, '--acp', '--state-dir', root],
          cwd: root,
          inheritParentEnv: false,
          env: { HOME: root, USERPROFILE: root },
        });
        clients.push(client);
        return client;
      },
    });
    const provider = createAcpStdioSessionProvider({
      config: { id: 'mock-cancel-cause', clientId: 'acp', defaultModel: '', mcpSupport: false },
      acpConfig: () => ({}),
      projectRoot: root,
      model: '',
      lifetime: lifetime.signal,
      leases,
      assertCurrent() {},
    });
    const bridge = new AgentSessionBridgeService({
      catId: 'mock-cancel-cause',
      provider,
      passHostOptions: true,
      resolveHostSession: () => ({ sessionId: 'cancel-cause-host' }),
    });
    t.after(async () => {
      controller.abort();
      lifetime.abort();
      await leases.stop();
    });

    const stream = bridge.invoke('#wait', {
      invocationId: 'cancel-cause-first',
      signal: controller.signal,
      workingDirectory: root,
    });
    let original;
    let waiting = false;
    while (!waiting) {
      const { value, done } = await stream.next();
      assert.equal(done, false, 'the first turn keeps streaming until the mock is waiting');
      if (value.type === 'session_init') original = value.sessionId;
      if (value.type === 'text' && value.content === 'waiting') waiting = true;
    }
    original ??= (await readdir(root)).find((name) => name.endsWith('.json'))?.slice(0, -5);
    assert.ok(original, 'the first turn bound a native session');

    let outcome;
    if (abortWith) {
      const settled = stream.next();
      controller.abort(abortWith());
      outcome = await settled;
      await stream.return();
    } else {
      outcome = await stream.return();
    }

    assert.equal(clients[0].isAlive, false, 'the carrier that served the turn has exited');
    assert.equal(clients[0].isSessionResumableByLoad(original), resumable);
    const next = await leases.acquire(original, new AbortController().signal);
    assert.equal(next.resumeAvailable, resumable);
    assert.notEqual(next.client, clients[0], 'a resumed session is loaded on the next carrier');
    // The pool is single-flight, so the next turn can only lease once this probe releases.
    await next.release();
    if (abortWith) assert.equal(outcome.value?.errorCode, 'cancelled');

    // What the operator sees next: the cancelled session is loaded by id from the agent's own
    // storage, or a replacement is rebuilt from the replayed history and the old one stays on disk.
    const events = [];
    for await (const event of bridge.invoke('next message', {
      invocationId: 'cancel-cause-second',
      sessionId: original,
      workingDirectory: root,
      rebuildContextPrompt: REBUILD_REPLAY,
    }))
      events.push(event);
    const nextId = events.find((event) => event.type === 'session_init')?.sessionId;
    assert.ok(nextId, 'the next turn binds a native session');
    assert.equal(
      nextId === original,
      resumable,
      resumable ? 'the next turn continues the cancelled session' : 'the next turn binds a replacement',
    );
    assert.equal((await readdir(root)).filter((name) => name.endsWith('.json')).length, resumable ? 1 : 2);
    assert.ok(
      events.some((event) => event.type === 'text'),
      'the next turn replies',
    );
  });
}
