import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { prepareNativeMemberMcpSources } from '../dist/config/capabilities/agent-mcp/native-member-mcp-sources.js';
import { captureNativeMemberMcp } from '../dist/config/capabilities/agent-mcp/resolved-member-mcp.js';
import { withInvocationPluginMcpView } from '../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { callMcpProbe, writeMcpProbe } from './helpers/mcp-probe.js';

for (const source of ['capabilities', 'http-bearer', 'plugin-mcp']) {
  test(`Codex launch materializes admitted ${source} MCP configuration`, async (t) => {
    t.after(isolateAccountAuthEnvironment());
    const root = mkdtempSync(join(tmpdir(), 'codex-mcp-freeze-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const host = join(root, 'host');
    const project = join(root, 'project');
    mkdirSync(join(host, '.cat-cafe'), { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });
    copyFileSync(process.env.CAT_TEMPLATE_PATH, join(host, 'cat-template.json'));
    const keys = [
      'CAT_CAFE_CONFIG_ROOT',
      'CAT_CAFE_PROJECT_ALLOWED_ROOTS',
      'CODEX_MCP_FREEZE_TOKEN',
      'CODEX_MCP_FREEZE_ENV',
    ];
    const old = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.CAT_CAFE_CONFIG_ROOT = host;
    process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = root;
    process.env.CODEX_MCP_FREEZE_TOKEN = 'owned-bearer-before';
    process.env.CODEX_MCP_FREEZE_ENV = 'before';
    const all = catRegistry.getAllConfigs();
    const id = 'codex-mcp-freeze';
    catRegistry.register(id, {
      ...all.codex,
      id,
      accountRef: undefined,
      configurationSource: 'native_tool',
      defaultModel: 'fixture-model',
    });
    t.after(() => {
      old.forEach((value, key) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      catRegistry.reset();
      Object.entries(all).forEach(([key, config]) => {
        catRegistry.register(key, config);
      });
    });
    const pluginId = 'fixture-plugin';
    const probePath = join(root, 'native-probe.mjs');
    writeMcpProbe(
      probePath,
      `return {
      scope: process.env.FIXTURE_SCOPE,
      invocation: JSON.parse(readFileSync(process.env.CAT_CAFE_CREDENTIAL_FILE, 'utf8')).invocationId,
      action: process.env.CLOWDER_PLUGIN_ACTION_TOKEN,
    };`,
    );
    const capabilityId = source === 'plugin-mcp' ? `plugin:${pluginId}:native` : 'fixture-server';
    const serverName = capabilityId.replaceAll(':', '__');
    const writeConfig = (value) => {
      writeFileSync(
        join(host, '.cat-cafe', 'capabilities.json'),
        JSON.stringify({
          version: source === 'plugin-mcp' ? 2 : 1,
          capabilities: [
            {
              id: capabilityId,
              type: 'mcp',
              enabled: true,
              globalEnabled: true,
              ...(source === 'plugin-mcp' ? { source: 'plugin', pluginId } : {}),
              mcpServer:
                source === 'http-bearer'
                  ? {
                      transport: 'streamableHttp',
                      url: 'https://example.invalid/mcp',
                      headers: { aUtHoRiZaTiOn: `Bearer \${CODEX_MCP_FREEZE_TOKEN}` },
                    }
                  : {
                      command: process.execPath,
                      args: [`--fixture=${source === 'plugin-mcp' ? 'formal-unselected' : value}`],
                      env: { FIXTURE_SCOPE: value },
                    },
            },
          ],
        }),
      );
    };
    writeConfig('before');
    const view = {
      localCapabilityRoot: host,
      entries:
        source === 'plugin-mcp'
          ? [
              {
                capabilityId,
                pluginId,
                isCurrent: () => true,
                server: {
                  command: process.execPath,
                  args: [probePath, '--fixture=before'],
                  transport: 'stdio',
                  workingDir: host,
                  env: {
                    FIXTURE_SCOPE: `\${CODEX_MCP_FREEZE_ENV}`,
                    CLOWDER_PLUGIN_ACTION_TOKEN: 'owned-fixture-action',
                  },
                },
              },
            ]
          : [],
    };
    const frozen = await withInvocationPluginMcpView(() => captureNativeMemberMcp(id, project), view, {
      kind: 'member',
      projectRoot: project,
      memberCatId: id,
    });
    assert.ok(frozen.available);
    const admittedPlan = JSON.stringify(frozen);

    writeConfig('after');
    process.env.CODEX_MCP_FREEZE_TOKEN = 'owned-bearer-after';
    process.env.CODEX_MCP_FREEZE_ENV = 'after';
    function launch(invocationId) {
      const credentialFile = join(root, `${invocationId}.json`);
      writeFileSync(credentialFile, JSON.stringify({ invocationId, callbackToken: 'fixture-callback' }));
      const sources = prepareNativeMemberMcpSources(frozen, {
        CAT_CAFE_CAT_ID: id,
        CAT_CAFE_INVOCATION_ID: invocationId,
        CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback',
        CAT_CAFE_CREDENTIAL_FILE: credentialFile,
        CAT_CAFE_MCP_TRANSPORT: 'stdio',
      });
      assert.doesNotMatch(JSON.stringify(sources), /fixture-callback|owned-bearer/);
      const server = sources[serverName];
      assert.ok(server);
      return { server, credentialFile };
    }

    const first = launch('current-invocation');
    if (source === 'http-bearer') {
      assert.equal(
        frozen.servers.find(({ name }) => name === serverName)?.headers.aUtHoRiZaTiOn,
        'Bearer owned-bearer-before',
      );
    } else {
      assert.deepEqual(first.server.args, [...(source === 'plugin-mcp' ? [probePath] : []), '--fixture=before']);
      assert.equal(first.server.env.FIXTURE_SCOPE, 'before');
      assert.equal(first.server.env.CAT_CAFE_CALLBACK_TOKEN, undefined);
      if (source === 'plugin-mcp') {
        assert.equal(first.server.env.CAT_CAFE_CREDENTIAL_FILE, first.credentialFile);
        assert.deepEqual(await callMcpProbe(first.server), {
          scope: 'before',
          invocation: 'current-invocation',
          action: 'owned-fixture-action',
        });
        const next = launch('next-invocation');
        assert.equal(next.server.env.CAT_CAFE_CREDENTIAL_FILE, next.credentialFile);
        assert.deepEqual(await callMcpProbe(next.server), {
          scope: 'before',
          invocation: 'next-invocation',
          action: 'owned-fixture-action',
        });
      }
    }
    assert.equal(JSON.stringify(frozen), admittedPlan);
  });
}
