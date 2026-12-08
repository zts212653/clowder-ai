import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import {
  captureSessionMcpServers,
  materializeSessionMcpServers,
} from '../../dist/domains/cats/services/agents/providers/acp/acp-session-env.js';
import { NativePluginActions } from '../../dist/domains/plugin/declared/native-plugin-actions.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const clientId of ['kimi', 'opencode', 'acp'])
  test(`${clientId} stdio admission survives plugin activation without changing its process plan`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'acp-plugin-startup-'));
    const profileId = `plugin-startup-${clientId}`;
    const input = {
      projectRoot: root,
      config: {
        ...catRegistry.getAllConfigs().codex,
        id: profileId,
        clientId,
        provider: clientId === 'opencode' ? 'anthropic' : clientId,
        configurationSource: 'native_tool',
        accountRef: undefined,
        mcpSupport: false,
      },
      model: 'fixture-model',
      acpConfig: { command: process.execPath, startupArgs: [], bootstrapRoot: join(root, 'bootstrap') },
    };
    const admission = {
      instance: { pluginInstanceId: `isolated-${profileId}` },
      packageRecord: { manifest: { contributions: [{ type: 'mcp', id: 'isolated-mcp' }] } },
    };
    const actions = new NativePluginActions(async () => admission);
    const keysBefore = new Set(Object.keys(process.env));
    const bootstrapMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    t.after(async () => {
      actions.deactivateAll();
      for (const key of Object.keys(process.env)) if (!keysBefore.has(key)) delete process.env[key];
      if (bootstrapMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = bootstrapMode;
      rmSync(root, { recursive: true, force: true });
    });
    const member = configuredAcpMemberForAdmission(t, input);
    const { service } = member;
    const options = { workingDirectory: root, mcpSupport: false };
    await service.captureInvocationOptions(options);
    actions.activate(admission, 0, async () => undefined);
    const references = actions.environmentReferences(admission.instance.pluginInstanceId, 'isolated-mcp');
    const hostKeys = Object.values(references).map((reference) => reference.slice(2, -1));
    assert.equal(hostKeys.length, 2);
    assert.ok(
      hostKeys.every((key) => process.env[key]),
      'real plugin activation must publish its host references',
    );
    await service.captureInvocationOptions(options);
    assert.equal(member.matches(input), true, 'host-only plugin references cannot change ACP process identity');
    let childEnvironment;
    t.mock.method(AcpClient.prototype, 'initialize', async function () {
      childEnvironment = this.config.preparedEnv;
      throw new Error('fixture stopped before OS launch');
    });
    const output = await Array.fromAsync(service.invoke('fixture', options));
    assert.match(output.find(({ type }) => type === 'error')?.error ?? '', /fixture stopped before OS launch/);
    assert.ok(childEnvironment);
    assert.ok(hostKeys.every((key) => childEnvironment[key] === undefined));
    const selected = actions.environment(admission.instance.pluginInstanceId, 'isolated-mcp');
    const [server] = await materializeSessionMcpServers(
      captureSessionMcpServers([
        {
          name: 'selected-plugin',
          hostSource: 'plugin',
          command: process.execPath,
          args: [],
          env: Object.entries(references).map(([name, value]) => ({ name, value })),
        },
      ]),
    );
    assert.ok(
      server.env.some(({ name, value }) => name === 'CLOWDER_PLUGIN_ACTION_TOKEN' && value === selected[name]),
      'the selected MCP server must still receive the current Host connection through its reference',
    );
  });
