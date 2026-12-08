import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './helpers/setup-cat-registry.js';

test('invocation preserves the registered SDK transport while allowing tmux for an opted-in CLI', async (t) => {
  const { catRegistry, createCatId } = await import('@cat-cafe/shared');
  const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
  const { registerWorktrees, resolveWorktreeIdByPath } = await import(
    '../dist/domains/workspace/workspace-security.js'
  );
  const { openRegisteredNativeMemberRuntime } = await import('../scripts/helpers/registered-native-member.mjs');
  const root = mkdtempSync(join(tmpdir(), 'f318-tmux-contract-'));
  const previousCwd = process.cwd();
  const previous = {
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT,
    CAT_CAFE_MCP_CREDS_DIR: process.env.CAT_CAFE_MCP_CREDS_DIR,
    AUDIT_LOG_DIR: process.env.AUDIT_LOG_DIR,
  };
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = join(root, 'global');
  process.env.CAT_CAFE_MCP_CREDS_DIR = join(root, 'mcp-creds');
  process.env.AUDIT_LOG_DIR = join(root, 'audit');
  const saved = catRegistry.getAllIds().map((id) => [id, catRegistry.getOrThrow(id)] as const);
  const catId = createCatId('f318-tmux-sdk-probe');
  let host: Awaited<ReturnType<typeof openRegisteredNativeMemberRuntime>> | undefined;
  t.after(async () => {
    try {
      await host?.close();
    } finally {
      catRegistry.reset();
      for (const [id, { config, configurationTemplatePath }] of saved) {
        catRegistry.register(id, config, { configurationTemplatePath });
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  process.chdir(root);
  registerWorktrees([{ id: 'f318-tmux-contract', root, branch: 'fixture', head: 'fixture' }]);
  assert.ok(await resolveWorktreeIdByPath(root));
  host = await openRegisteredNativeMemberRuntime({
    projectRoot: root,
    configs: {
      [catId]: {
        ...catRegistry.getOrThrow('opus').config,
        id: catId,
        clientId: 'anthropic',
        carrier: 'sdk',
        provider: undefined,
        agentProvider: 'plugin:official.agent-claude-code/claude-sdk',
        configurationSource: 'native_tool',
        accountRef: undefined,
      },
    },
  });
  const sdk = await host.tryGetService(catId);
  assert.equal(sdk?.implementationKey, 'plugin:official.agent-claude-code/claude-sdk');
  assert.ok(sdk);
  for (const ownsTransport of [true, false]) {
    const routeOptions: import('../src/domains/cats/services/types.js').AgentServiceOptions[] = [];
    const service = {
      windowsProviderHosts: ownsTransport ? sdk.forInvocation().windowsProviderHosts : undefined,
      async *invoke(_prompt: string, options: import('../src/domains/cats/services/types.js').AgentServiceOptions) {
        routeOptions.push(options);
        yield { type: 'done' as const, catId, timestamp: Date.now() };
      },
    };
    const events = await Array.fromAsync(
      invokeSingleCat(
        {
          registry: {
            create: async () => ({ invocationId: 'fixture-inv', callbackToken: 'fixture-token' }),
            verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
          },
          sessionManager: {
            get: async () => undefined,
            getOrCreate: async () => ({}),
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => root,
          },
          threadStore: { get: async () => ({ projectPath: root }) },
          apiUrl: 'http://127.0.0.1:0',
          tmuxGateway: {},
        },
        {
          catId,
          service,
          userId: 'fixture-user',
          threadId: 'fixture-thread',
          prompt: 'fixture work',
          isLastCat: true,
        },
      ),
    );
    assert.ok(!events.some((event) => event.type === 'error'), JSON.stringify(events));
    assert.equal(routeOptions.length, 1);
    assert.equal(typeof routeOptions[0].spawnCliOverride, ownsTransport ? 'undefined' : 'function');
    assert.equal(typeof routeOptions[0].agentCarrierSessionFactory, ownsTransport ? 'undefined' : 'function');
  }
});
