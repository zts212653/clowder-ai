import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import {
  invocationPluginMcpIssues,
  withInvocationPluginMcpView,
} from '../../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { captureInvocationMcpSources } from '../../dist/config/capabilities/invoke-mcp-config.js';
import { resolveConfiguredMemberMcpFamilies } from '../../dist/config/capabilities/member-mcp-families.js';
import { reconcileCatRegistry } from '../../dist/config/cat-registry-reconciliation.js';
import { freezeAcpInvocationOptions } from '../../dist/domains/plugin/declared/agent-adapter/launch/frozen-acp-invocation-options.js';
import { assertSharedPluginMcpAccess } from '../../dist/routes/plugin-shared-mcp-access.js';

function createFixture(t, { agy = true, mcpWhitelist, mcpSupport = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-optional-mcp-'));
  const workspace = join(root, 'workspace');
  const savedConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  const savedMembers = catRegistry.getAllConfigs();
  process.env.CAT_CAFE_CONFIG_ROOT = root;

  mkdirSync(join(root, '.cat-cafe'), { recursive: true });
  mkdirSync(join(workspace, '.cat-cafe'), { recursive: true });
  copyFileSync(resolve('../../cat-template.json'), join(root, 'cat-template.json'));

  const catId = agy ? 'gemini' : 'codex';
  const writeCatalog = (nextWhitelist = mcpWhitelist, nextMcpSupport = mcpSupport) => {
    const catalog = JSON.parse(readFileSync(join(root, 'cat-template.json'), 'utf8'));
    const variant = catalog.breeds.find((breed) => breed.catId === catId).variants[0];
    if (agy) {
      variant.clientId = 'google';
      variant.carrier = 'acp';
      variant.defaultModel = 'gemini-4-argon-high';
      variant.accountRef = 'gemini';
      variant.agentProvider = 'plugin:official.agent-agy/agy';
      variant.agyProfile = {
        enabled: true,
        carrier: 'acp',
        profileId: 'argon',
        model: 'gemini-4-argon-high',
        autoApprove: true,
        trustedWorkspaces: [],
      };
      variant.acp = {
        command: 'agy',
        startupArgs: ['acp'],
        ...(nextWhitelist !== undefined ? { mcpWhitelist: nextWhitelist } : {}),
      };
    } else {
      variant.clientId = 'acp';
      variant.carrier = 'acp';
      variant.defaultModel = 'fixture-model';
      variant.acp = {
        command: 'fixture-acp',
        startupArgs: [],
        ...(nextWhitelist !== undefined ? { mcpWhitelist: nextWhitelist } : {}),
      };
    }
    variant.mcpSupport = nextMcpSupport;
    writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(catalog));
    reconcileCatRegistry(root, new Set(catRegistry.getAllIds()));
  };

  writeCatalog();

  t.after(() => {
    if (savedConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = savedConfigRoot;
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedMembers)) catRegistry.register(id, config);
    rmSync(root, { recursive: true, force: true });
  });

  const writeCapabilities = (dir, capabilities) => {
    writeFileSync(join(dir, '.cat-cafe/capabilities.json'), JSON.stringify({ version: 2, capabilities }));
  };
  const writeMcpJson = (dir, mcpServers) => {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers }));
  };

  return { root, workspace, catId, writeCatalog, writeCapabilities, writeMcpJson };
}

function builtinCap(id, extra = {}) {
  const family = id.slice('cat-cafe-'.length);
  return {
    id,
    type: 'mcp',
    source: 'cat-cafe',
    enabled: true,
    globalEnabled: true,
    mcpServer: { command: process.execPath, args: [resolve(`../mcp-server/dist/${family}.js`)] },
    ...extra,
  };
}

function externalCap(id, args = [`--${id}`], extra = {}) {
  return {
    id,
    type: 'mcp',
    source: 'external',
    enabled: true,
    globalEnabled: true,
    mcpServer: { command: process.execPath, args },
    ...extra,
  };
}

function pluginCap(pluginId, resource, extra = {}) {
  return {
    id: `plugin:${pluginId}:${resource}`,
    type: 'mcp',
    source: 'plugin',
    pluginId,
    enabled: true,
    globalEnabled: true,
    mcpServer: { command: process.execPath, args: [`--${resource}`] },
    ...extra,
  };
}

test('AGY Official ACP defaults to enabled built-in Clowder MCPs and excludes unselected external, plugin, and .mcp.json servers', async (t) => {
  const f = createFixture(t, { agy: true });
  const caps = [
    builtinCap('cat-cafe-collab'),
    builtinCap('cat-cafe-memory'),
    builtinCap('cat-cafe-audio', { blockedCats: [f.catId] }),
    builtinCap('cat-cafe-signals', { enabled: false, globalEnabled: false, blockedCats: [f.catId] }),
    externalCap('probe-connected', ['--broken-probe']),
    externalCap('pencil', ['--pencil']),
    pluginCap('dev.fixture', 'tool'),
  ];
  f.writeCapabilities(f.root, caps);
  f.writeCapabilities(f.workspace, caps);
  f.writeMcpJson(f.root, {
    'probe-connected': { command: process.execPath, args: ['--broken-root'] },
    'root-local-mcp': { command: process.execPath, args: ['--root-local'] },
  });
  f.writeMcpJson(f.workspace, {
    'probe-connected': { command: process.execPath, args: ['--broken-workspace'] },
    'local-project-mcp': { command: process.execPath, args: ['--local'] },
  });

  const frozen = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(frozen.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'cat-cafe-memory',
  ]);

  const families = await resolveConfiguredMemberMcpFamilies(f.root, f.catId, f.workspace);
  assert.deepEqual([...families].sort(), ['collab', 'memory']);

  await assert.rejects(
    () =>
      assertSharedPluginMcpAccess(
        {
          catId: f.catId,
          threadId: 'thread-1',
          userId: 'owner',
          sharedMcpContext: { capabilityRoot: f.root, workspaceRoot: f.workspace },
        },
        { capabilityId: 'plugin:dev.fixture:tool', pluginId: 'dev.fixture' },
        {
          threadStore: { get: async () => ({ id: 'thread-1', createdBy: 'owner', projectPath: f.workspace }) },
          supervisor: { resolveMemberMcpView: async () => undefined },
        },
      ),
    /Plugin MCP capability is unavailable/,
  );

  // Even a malformed workspace .mcp.json must not block default AGY ACP chat when no external MCP is selected.
  writeFileSync(join(f.workspace, '.mcp.json'), '{not-valid-json');
  const withBrokenJson = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(withBrokenJson.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'cat-cafe-memory',
  ]);

  // Respects project policy when all built-in Clowder MCPs are absent or disabled.
  f.writeCapabilities(f.workspace, [externalCap('probe-connected', ['--broken-probe'])]);
  const noBuiltins = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(noBuiltins.frozenAcpMcpServers, []);
  assert.deepEqual(await resolveConfiguredMemberMcpFamilies(f.root, f.catId, f.workspace), []);

  // Unselected unavailable local plugins must not emit tool issues when AGY ACP uses default built-ins.
  f.writeCapabilities(f.workspace, [builtinCap('cat-cafe-collab')]);
  const { frozen: withUnavailablePlugin, issues } = await withInvocationPluginMcpView(
    async () => ({
      frozen: await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace }),
      issues: invocationPluginMcpIssues(),
    }),
    {
      localCapabilityRoot: f.workspace,
      entries: [
        {
          capabilityId: 'plugin:dev.local:broken',
          pluginId: 'dev.local',
          installationPolicy: {
            id: 'plugin:dev.local:broken',
            type: 'mcp',
            source: 'plugin',
            pluginId: 'dev.local',
            enabled: true,
          },
          policySourceRef: 'plugin-activation:broken:1',
          server: {
            command: process.execPath,
            args: ['--broken'],
            env: {},
            transport: 'stdio',
            workingDir: f.workspace,
          },
          isCurrent: () => false,
        },
      ],
    },
    { kind: 'member', projectRoot: f.workspace, memberCatId: f.catId },
  );
  assert.deepEqual(
    withUnavailablePlugin.frozenAcpMcpServers.map((server) => server.name),
    ['cat-cafe-collab'],
  );
  assert.deepEqual(issues, []);
});

test('AGY Official ACP includes external and plugin MCPs from capabilities.json only when explicitly whitelisted and permitted by project policy', async (t) => {
  const f = createFixture(t, {
    agy: true,
    mcpWhitelist: ['cat-cafe-collab', 'pencil', 'blocked-ext', 'plugin:dev.fixture:tool'],
  });
  const caps = [
    builtinCap('cat-cafe-collab'),
    builtinCap('cat-cafe-memory'),
    externalCap('pencil', ['--pencil-cap']),
    externalCap('blocked-ext', ['--blocked-cap'], { blockedCats: [f.catId] }),
    externalCap('probe-connected', ['--broken-probe']),
    pluginCap('dev.fixture', 'tool'),
    pluginCap('dev.fixture', 'unselected'),
  ];
  f.writeCapabilities(f.root, caps);
  f.writeCapabilities(f.workspace, caps);
  f.writeMcpJson(f.workspace, {
    'blocked-ext': { command: process.execPath, args: ['--blocked-from-mcp-json'] },
    'probe-connected': { command: process.execPath, args: ['--broken-workspace'] },
    'unselected-local': { command: process.execPath, args: ['--unselected-local'] },
  });

  const frozen = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(frozen.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'pencil',
    'plugin__dev.fixture__tool',
  ]);
  assert.deepEqual(frozen.frozenAcpMcpServers.find((server) => server.name === 'pencil')?.args, ['--pencil-cap']);

  assert.deepEqual(await resolveConfiguredMemberMcpFamilies(f.root, f.catId, f.workspace), ['collab']);

  const admittedRoot = await assertSharedPluginMcpAccess(
    {
      catId: f.catId,
      threadId: 'thread-1',
      userId: 'owner',
      sharedMcpContext: { capabilityRoot: f.root, workspaceRoot: f.workspace },
    },
    { capabilityId: 'plugin:dev.fixture:tool', pluginId: 'dev.fixture' },
    {
      threadStore: { get: async () => ({ id: 'thread-1', createdBy: 'owner', projectPath: f.workspace }) },
      supervisor: { resolveMemberMcpView: async () => undefined },
    },
  );
  assert.equal(admittedRoot, f.workspace);
});

test('AGY Official ACP includes project .mcp.json servers only when explicitly whitelisted, including .mcp.json-only allowlists and currentness tracking', async (t) => {
  const f = createFixture(t, { agy: true, mcpWhitelist: ['cat-cafe-collab', 'local-tool'] });
  const caps = [builtinCap('cat-cafe-collab'), externalCap('probe-connected', ['--broken-probe'])];
  f.writeCapabilities(f.root, caps);
  f.writeCapabilities(f.workspace, caps);
  f.writeMcpJson(f.workspace, {
    'local-tool': { command: process.execPath, args: ['--local-v1'] },
    'probe-connected': { command: process.execPath, args: ['--broken-workspace'] },
  });

  const tracked = await captureInvocationMcpSources(() =>
    freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace }),
  );
  assert.deepEqual(tracked.value.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'local-tool',
  ]);
  assert.deepEqual(tracked.value.frozenAcpMcpServers.find((server) => server.name === 'local-tool')?.args, [
    '--local-v1',
  ]);
  assert.equal(tracked.isCurrent(), true);

  // Mutating the explicitly-selected .mcp.json invalidates admission currentness.
  f.writeMcpJson(f.workspace, {
    'local-tool': { command: process.execPath, args: ['--local-v2'] },
    'probe-connected': { command: process.execPath, args: ['--broken-workspace'] },
  });
  assert.equal(tracked.isCurrent(), false);

  // Whitelisting ONLY a project .mcp.json server works for both capture and shared family projection without throwing.
  f.writeCatalog(['local-tool']);
  const localOnly = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(
    localOnly.frozenAcpMcpServers.map((server) => server.name),
    ['local-tool'],
  );
  assert.deepEqual(localOnly.frozenAcpMcpServers[0].args, ['--local-v2']);
  assert.deepEqual(await resolveConfiguredMemberMcpFamilies(f.root, f.catId, f.workspace), []);

  // Also works in the main project root when an unmanaged server is explicitly whitelisted from root .mcp.json.
  f.writeMcpJson(f.root, {
    'root-tool': { command: process.execPath, args: ['--root-only'] },
    'probe-connected': { command: process.execPath, args: ['--broken-root'] },
  });
  f.writeCatalog(['cat-cafe-collab', 'root-tool']);
  const rootSelected = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.root });
  assert.deepEqual(rootSelected.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'root-tool',
  ]);

  // Carrier-isolated capability in capabilities.json can still be authorized via explicit whitelist + project .mcp.json.
  f.writeCapabilities(f.workspace, [
    builtinCap('cat-cafe-collab'),
    externalCap('node_repl', ['--from-codex'], { discoveredFrom: 'codex' }),
  ]);
  f.writeMcpJson(f.workspace, {
    node_repl: { command: process.execPath, args: ['--explicit-local-repl'] },
    'probe-connected': { command: process.execPath, args: ['--broken-workspace'] },
  });
  f.writeCatalog(['node_repl']);
  const carrierProject = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(
    carrierProject.frozenAcpMcpServers.map((server) => server.name),
    ['node_repl'],
  );
  assert.deepEqual(carrierProject.frozenAcpMcpServers[0].args, ['--explicit-local-repl']);

  // Missing explicit whitelist entry still fails fast.
  f.writeCatalog(['nonexistent-server']);
  await assert.rejects(
    () => freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace }),
    /MCP whitelist entries.*missing/,
  );

  // Turning off mcpSupport clears all servers even with an explicit whitelist.
  f.writeCatalog(['cat-cafe-collab', 'local-tool'], false);
  const disabled = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(disabled.frozenAcpMcpServers, []);
});

test('non-AGY ACP members retain existing default auto-inclusion of enabled external and user-project .mcp.json servers', async (t) => {
  const f = createFixture(t, { agy: false, mcpWhitelist: [] });
  const caps = [builtinCap('cat-cafe-collab'), externalCap('pencil', ['--pencil'])];
  f.writeCapabilities(f.root, caps);
  f.writeCapabilities(f.workspace, caps);
  f.writeMcpJson(f.workspace, {
    'local-tool': { command: process.execPath, args: ['--local'] },
  });

  const frozen = await freezeAcpInvocationOptions(f.catId, { workingDirectory: f.workspace });
  assert.deepEqual(frozen.frozenAcpMcpServers.map((server) => server.name).sort(), [
    'cat-cafe-collab',
    'local-tool',
    'pencil',
  ]);
});
