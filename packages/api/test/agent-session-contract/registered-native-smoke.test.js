import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../dist/domains/plugin/bundled-package-index.js';
import {
  openBundledAgentRuntime,
  openRegisteredNativeMemberRuntime,
} from '../../scripts/helpers/registered-native-member.mjs';

test('the F333 smoke admits shipped official Workers through Manager without a legacy carrier fallback', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const parent = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'f333-registered-'));
  const prior = catRegistry.getAllConfigs();
  let host;
  t.after(async () => {
    try {
      await host?.close();
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(prior)) catRegistry.register(id, config);
      assert.equal(dirname(projectRoot), parent);
      await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const members = [
    ['smoke-codeagent', 'codeagent', 'app_server', 'official.agent-codeagent', 'codeagent'],
    ['smoke-codeagent-cli', 'codeagent', 'cli', 'official.agent-codeagent', 'codeagent-cli'],
    ['smoke-claude-cli', 'anthropic', 'cli', 'official.agent-claude-code', 'claude-code'],
    ['smoke-claude-sdk', 'anthropic', 'sdk', 'official.agent-claude-code', 'claude-code'],
    ['smoke-codex', 'openai', 'app_server', 'official.agent-codex', 'codex'],
    ['smoke-codex-cli', 'openai', 'cli', 'official.agent-codex', 'codex'],
    ['smoke-agy', 'google', 'cli', 'official.agent-agy', 'agy'],
    ['smoke-opencode-acp', 'opencode', 'acp', 'official.agent-opencode', 'opencode'],
    ['smoke-opencode-run-json', 'opencode', 'cli', 'official.agent-opencode', 'opencode'],
  ];
  const configs = Object.fromEntries(
    members.map(([id, clientId, carrier]) => [
      id,
      {
        ...prior.opus,
        id,
        clientId,
        carrier,
        provider: undefined,
        agentProvider: undefined,
        configurationSource: 'native_tool',
        accountRef: undefined,
        mcpSupport: id !== 'smoke-opencode-run-json',
      },
    ]),
  );
  configs['smoke-retired'] = { ...configs['smoke-claude-cli'], id: 'smoke-retired', carrier: 'interactive_pty' };
  host = await openRegisteredNativeMemberRuntime({ projectRoot, configs });
  for (const [id, , , pluginId, contributionId] of members) {
    const service = await host.tryGetService(id);
    assert.ok(service instanceof RegisteredSessionAgentService, id);
    assert.equal(service.implementationKey, `plugin:${pluginId}/${contributionId}`);
    if (pluginId === 'official.agent-claude-code') {
      assert.equal(service.windowsProviderHosts, true, `${id} must declare invocation-owned jobs`);
      assert.equal(service.forInvocation().windowsProviderHosts, true, `${id} must keep the flag when frozen`);
    }
    const { plugin } = await host.manager.get(pluginId);
    assert.equal(plugin.packageDigest, BUNDLED_PACKAGE_ARCHIVES[pluginId].packageDigest);
    assert.equal(plugin.live, 'running');
  }
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const appServer = host.registry.resolve(ref, { catId: 'smoke-codex' });
  const cli = host.registry.resolve(ref, { catId: 'smoke-codex-cli' });
  assert.equal(appServer?.contextIdentity?.carrier, 'app_server');
  assert.equal(appServer?.sessionLifetime, 'turn');
  assert.equal(appServer?.contextCapability, undefined);
  assert.equal(cli?.contextIdentity?.carrier, 'exec_json');
  assert.equal(typeof cli?.contextCapability, 'function');
  assert.equal(await host.tryGetService('smoke-retired'), undefined);
  const { plugin } = await host.manager.get('official.agent-agy');
  await host.manager.setEnabled('official.agent-agy', { enabled: false, expectedRevision: plugin.lifecycleRevision });
  assert.equal(await host.tryGetService('smoke-agy'), undefined);
});

test('the sole bundled CodeAgent registers both carriers after reopening the same project', async (t) => {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const parent = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'registered-restart-'));
  const pluginId = 'official.agent-codeagent';
  const options = { projectRoot, pluginIds: [pluginId] };
  let host;
  t.after(async () => {
    await host?.close();
    assert.equal(dirname(projectRoot), parent);
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
  });
  host = await openBundledAgentRuntime(options);
  await host.close();
  host = await openBundledAgentRuntime(options);
  for (const contributionId of ['codeagent', 'codeagent-cli']) {
    assert.ok(host.registry.has({ pluginId, contributionId }), contributionId);
  }
});
