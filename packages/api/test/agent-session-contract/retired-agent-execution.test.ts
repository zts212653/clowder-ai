import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { createConfiguredAcpMember } from '../../src/domains/cats/services/agents/session-contract/configured-acp-member.js';
import '../helpers/setup-cat-registry.js';
import { windowsPluginAgentBindingFailure } from '../../src/domains/plugin/declared/windows-plugin-agent-binding.js';

const thirdParty = { pluginId: 'local.acp.fixture', contributionId: 'worker' };

test('retired direct client roles are unavailable before either plugin or built-in selection', () => {
  for (const clientId of ['pi', 'catagent', 'antigravity'] as const) {
    for (const strict of [false, true]) {
      const unavailable = windowsPluginAgentBindingFailure(
        strict,
        { clientId, carrier: 'cli', agentProvider: 'plugin:local.acp.fixture/worker' },
        undefined,
        thirdParty,
      );
      assert.equal(
        unavailable?.code,
        clientId === 'antigravity' ? 'AGY_IDE_EXECUTION_RETIRED' : 'AGENT_EXECUTION_RETIRED',
      );
    }
  }
});

test('a stored ACP launcher for a retired protocol cannot fall through to the generic process pool', () => {
  const member = { clientId: 'acp', carrier: 'acp' } as const;
  for (const acp of [
    { command: 'pi-acp.cmd', startupArgs: [] },
    { command: 'node.exe', startupArgs: ['C:/runtime/pi-acp-bridge.js'] },
    { command: 'fixture', startupArgs: [], protocolAdapter: 'icode' as const },
  ]) {
    assert.equal(windowsPluginAgentBindingFailure(false, member, acp, undefined)?.code, 'AGENT_EXECUTION_RETIRED');
  }
  assert.equal(
    windowsPluginAgentBindingFailure(false, member, { command: 'fixture', startupArgs: [] }, thirdParty),
    undefined,
  );
});

test('the direct ACP factory rejects retired launchers before transport setup', () => {
  const profileId = createCatId('retired-fixture');
  const config = { ...catRegistry.getOrThrow(createCatId('codex')).config, id: profileId, clientId: 'acp' as const };
  for (const launcher of [
    { command: 'pi-acp.cmd', startupArgs: [] },
    { command: 'fixture', startupArgs: [], protocolAdapter: 'icode' as const },
  ]) {
    assert.throws(
      () =>
        createConfiguredAcpMember({
          projectRoot: process.cwd(),
          config,
          model: 'fixture-model',
          acpConfig: { ...launcher, transport: 'httpstream' },
        }),
      /原有的执行入口已退役/,
    );
  }
});

test('the ACP factory rejects a retired identity after resolving the launch arguments', () => {
  const profileId = createCatId('retired-expanded-fixture');
  const config = {
    ...catRegistry.getOrThrow(createCatId('codex')).config,
    id: profileId,
    clientId: 'acp' as const,
    accountRef: 'missing-retired-fixture-account',
  };
  assert.throws(
    () =>
      createConfiguredAcpMember({
        projectRoot: process.cwd(),
        config,
        model: 'pi-acp-bridge',
        acpConfig: { command: 'node', startupArgs: ['synthetic/${model}.js'] },
      }),
    /原有的执行入口已退役/,
  );
});

test('a generic ACP launcher cannot take over a saved packaged profile', () => {
  const id = createCatId('delegated-profile-fixture');
  assert.throws(
    () =>
      createConfiguredAcpMember({
        projectRoot: process.cwd(),
        config: {
          ...catRegistry.getOrThrow(createCatId('codex')).config,
          id,
          clientId: 'acp',
          carrier: 'acp',
          agyProfile: { enabled: true, carrier: 'acp' },
        },
        model: 'fixture-model',
        acpConfig: { command: 'fixture', startupArgs: [] },
      }),
    /Use the bound Agent adapter for the native profile/,
  );
});
