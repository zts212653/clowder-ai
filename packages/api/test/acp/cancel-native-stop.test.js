import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { createAcpStdioSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-session-provider.js';

for (const consumerReturn of [false, true]) {
  test(
    'configured ACP awaits native teardown after ' + (consumerReturn ? 'consumer release' : 'user cancellation'),
    {
      timeout: 15_000,
    },
    async (t) => {
      const projectRoot = await mkdtemp(join(tmpdir(), 'owned-native-stop-'));
      const fixture = fileURLToPath(new URL('../fixtures/codeagent-mock.mjs', import.meta.url));
      const closeEntered = Promise.withResolvers();
      const allowClose = Promise.withResolvers();
      const client = new AcpClient({
        command: process.execPath,
        args: [fixture, '--acp', '--state-dir', projectRoot],
        cwd: projectRoot,
        inheritParentEnv: false,
        env: { HOME: projectRoot, USERPROFILE: projectRoot },
      });
      const physicalClose = client.close.bind(client);
      client.close = async () => {
        closeEntered.resolve();
        await allowClose.promise;
        await physicalClose();
      };
      const lifetime = new AbortController();
      const leases = createAcpStdioLeases({
        maxProcesses: 1,
        multiplex: false,
        idleTtlMs: 60_000,
        lifetime: lifetime.signal,
        createClient: () => client,
      });
      const id = 'mock-native-stop';
      const provider = createAcpStdioSessionProvider({
        config: { id, clientId: 'acp', defaultModel: '', mcpSupport: false },
        acpConfig: () => ({}),
        projectRoot,
        model: '',
        lifetime: lifetime.signal,
        leases,
        assertCurrent() {},
      });
      const bridge = new AgentSessionBridgeService({
        catId: id,
        provider,
        passHostOptions: true,
        resolveHostSession: () => ({ sessionId: 'owned-host-session' }),
      });
      const controller = new AbortController();
      t.after(async () => {
        allowClose.resolve();
        controller.abort();
        lifetime.abort();
        await physicalClose();
        await leases.stop();
        assert.equal(client.isAlive, false);
        await rm(projectRoot, { recursive: true, force: true });
      });
      const stream = bridge.invoke('#wait', {
        invocationId: 'owned-stop-invocation',
        signal: controller.signal,
        workingDirectory: projectRoot,
      });
      let seen = false;
      while (!seen) {
        const event = await stream.next();
        assert.equal(event.done, false, JSON.stringify(event.value));
        seen = event.value.type === 'text' && event.value.content === 'waiting';
      }
      let settled = false;
      const terminal = (consumerReturn ? stream.return() : stream.next()).then((event) => {
        settled = true;
        return event;
      });
      if (!consumerReturn) controller.abort();
      await Promise.race([
        closeEntered.promise,
        terminal.then(() => assert.fail('turn completed before the owned native process retired')),
      ]);
      assert.equal(client.isAlive, true);
      assert.equal(client.isSafeForSingleFlightReuse, false);
      assert.equal(settled, false);
      allowClose.resolve();
      const outcome = await terminal;
      assert.equal(outcome.done, consumerReturn);
      if (!consumerReturn) {
        assert.equal(outcome.value.type, 'done');
        assert.equal(outcome.value.errorCode, 'cancelled');
      }
      assert.equal(client.isAlive, false);
    },
  );
}
