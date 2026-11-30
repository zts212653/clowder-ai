import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  bootstrapCapabilities,
  CORE_REQUIRED_SPLIT_IDS,
  ensureCoreManagedMcps,
  healCatCafeMcpTopology,
  isExternalMcpServerAllowedForCarrier,
  isOptionalModuleSplitId,
  mergeDiscoveryProvenance,
  OPTIONAL_MODULE_SPLIT_IDS,
  resolveServersForCat,
} from '../dist/config/capabilities/capability-orchestrator.js';
import {
  resolveAcpMcpServers,
  resolveDisabledServerIds,
} from '../dist/domains/cats/services/agents/providers/acp/acp-mcp-resolver.js';

const ANALYSIS_ID = 'plugin:dev.clowder.video-analysis:video-analysis-toolset';
const GENERATION_ID = 'plugin:dev.clowder.video-generation:video-generation-toolset';

const mcp = (args = ['server.js']) => ({ command: 'node', args });

const entry = (overrides) => ({
  type: 'mcp',
  enabled: true,
  globalEnabled: true,
  source: 'cat-cafe',
  mcpServer: mcp(),
  ...overrides,
});

const configOf = (capabilities) => ({ version: 2, capabilities });

function videoPlugin(id, pluginId, enabled) {
  return entry({
    id,
    source: 'plugin',
    pluginId,
    enabled,
    globalEnabled: enabled,
    mcpServer: mcp([`${pluginId}.js`]),
  });
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-surface-governance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  return root;
}

test('core and optional managed splits are classified separately', () => {
  assert.deepEqual([...CORE_REQUIRED_SPLIT_IDS], ['cat-cafe-collab', 'cat-cafe-memory']);
  assert.deepEqual(
    [...OPTIONAL_MODULE_SPLIT_IDS],
    ['cat-cafe-signals', 'cat-cafe-limb', 'cat-cafe-audio', 'cat-cafe-finance'],
  );
  for (const id of CORE_REQUIRED_SPLIT_IDS) assert.equal(isOptionalModuleSplitId(id), false);
  for (const id of OPTIONAL_MODULE_SPLIT_IDS) assert.equal(isOptionalModuleSplitId(id), true);
});

test('healing an empty config enables only the core collaboration surface', () => {
  const result = ensureCoreManagedMcps(configOf([]), { catCafeRepoRoot: '/fake/root' });
  assert.equal(result.migrated, true);
  assert.equal(result.config.capabilities.length, 6);
  for (const id of CORE_REQUIRED_SPLIT_IDS) {
    const cap = result.config.capabilities.find((candidate) => candidate.id === id);
    assert.ok(cap, `${id} must be materialized`);
    assert.equal(cap.enabled, true, `${id} is part of the always-on core`);
    // Fresh entries may omit globalEnabled; readCapabilitiesConfig fills it from enabled.
    assert.equal(cap.globalEnabled ?? cap.enabled, true, `${id} global switch follows the core default`);
  }
  for (const id of OPTIONAL_MODULE_SPLIT_IDS) {
    const cap = result.config.capabilities.find((candidate) => candidate.id === id);
    assert.ok(cap, `${id} must be materialized so enabling never needs a reinstall`);
    assert.equal(cap.enabled, false, `${id} must start dark`);
    assert.equal(cap.globalEnabled, false, `${id} must not inherit collab's enabled state`);
  }
});

test('healing preserves an explicit switch on an existing optional module', () => {
  const config = configOf([
    entry({ id: 'cat-cafe-collab' }),
    entry({ id: 'cat-cafe-memory' }),
    entry({ id: 'cat-cafe-signals', enabled: true, globalEnabled: true }),
  ]);
  const result = ensureCoreManagedMcps(config, { catCafeRepoRoot: '/fake/root' });
  assert.equal(result.migrated, true);
  assert.equal(
    result.config.capabilities.find((candidate) => candidate.id === 'cat-cafe-signals')?.enabled,
    true,
    'an owner-enabled module stays enabled',
  );
  for (const id of ['cat-cafe-limb', 'cat-cafe-audio', 'cat-cafe-finance']) {
    assert.equal(result.config.capabilities.find((candidate) => candidate.id === id)?.enabled, false);
  }
});

test('discovered external MCPs are bound to the carrier whose config found them', () => {
  const discovered = { source: 'external', discoveredFrom: 'codex' };
  assert.equal(isExternalMcpServerAllowedForCarrier(discovered, 'openai'), true);
  assert.equal(isExternalMcpServerAllowedForCarrier(discovered, 'anthropic'), false);
  assert.equal(isExternalMcpServerAllowedForCarrier(discovered, 'google'), false);
  assert.equal(isExternalMcpServerAllowedForCarrier(discovered, 'acp'), false);
  assert.equal(isExternalMcpServerAllowedForCarrier({ ...discovered, allowCrossCarrier: true }, 'anthropic'), true);
  // No proven owner (unknown label / missing carrier / user-authored entry) keeps prior behavior.
  assert.equal(isExternalMcpServerAllowedForCarrier({ source: 'external' }, 'anthropic'), true);
  assert.equal(
    isExternalMcpServerAllowedForCarrier({ source: 'external', discoveredFrom: 'unknown-tool' }, 'anthropic'),
    true,
  );
  assert.equal(isExternalMcpServerAllowedForCarrier(discovered, undefined), true);
  // Only external entries are constrained; managed and plugin entries are untouched.
  assert.equal(isExternalMcpServerAllowedForCarrier({ source: 'cat-cafe' }, 'anthropic'), true);
  assert.equal(isExternalMcpServerAllowedForCarrier({ source: 'plugin' }, 'anthropic'), true);
});

test('a codex-discovered MCP does not leak into other members tool surface', () => {
  const config = configOf([
    entry({ id: 'cat-cafe-collab' }),
    entry({ id: 'node_repl', source: 'external', discoveredFrom: 'codex' }),
  ]);
  const forCodex = resolveServersForCat(config, 'codex');
  assert.equal(forCodex.find((server) => server.name === 'node_repl')?.enabled, true);

  for (const catId of ['opus', 'gemini', 'antigravity', 'kimi']) {
    const servers = resolveServersForCat(config, catId);
    assert.equal(
      servers.find((server) => server.name === 'node_repl')?.enabled,
      false,
      `node_repl must not be enabled for ${catId}`,
    );
  }

  const explicitlyShared = configOf([
    entry({ id: 'shared_mcp', source: 'external', discoveredFrom: 'codex', allowCrossCarrier: true }),
  ]);
  assert.equal(
    resolveServersForCat(explicitlyShared, 'opus').find((server) => server.name === 'shared_mcp')?.enabled,
    true,
    'explicit cross-carrier opt-in keeps working',
  );
});

test('video plugin negative fixture: off -> analysis on -> both on -> analysis off', async (t) => {
  const root = await tempRoot(t);
  const config = configOf([
    entry({ id: 'cat-cafe-collab' }),
    videoPlugin(ANALYSIS_ID, 'dev.clowder.video-analysis', false),
    videoPlugin(GENERATION_ID, 'dev.clowder.video-generation', false),
  ]);
  const analysisName = ANALYSIS_ID.replaceAll(':', '__');
  const generationName = GENERATION_ID.replaceAll(':', '__');
  const surface = () => {
    const servers = resolveServersForCat(config, 'codex');
    return {
      analysis: servers.find((server) => server.name === analysisName)?.enabled,
      generation: servers.find((server) => server.name === generationName)?.enabled,
      core: servers.find((server) => server.name === 'cat-cafe-collab')?.enabled,
    };
  };
  const setAnalysis = (enabled) => {
    const cap = config.capabilities.find((candidate) => candidate.id === ANALYSIS_ID);
    cap.enabled = enabled;
    cap.globalEnabled = enabled;
  };

  // 1. Both video plugins closed: materialized entries but no exposure.
  assert.deepEqual(surface(), { analysis: false, generation: false, core: true });
  assert.equal(resolveDisabledServerIds(root, 'codex', config).has(ANALYSIS_ID), true);
  assert.equal(resolveDisabledServerIds(root, 'codex', config).has(GENERATION_ID), true);
  assert.deepEqual(
    await resolveAcpMcpServers(root, [ANALYSIS_ID, GENERATION_ID], undefined, {
      mcpSupport: true,
      catId: 'codex',
      capabilitiesConfig: config,
      disabledServerIds: resolveDisabledServerIds(root, 'codex', config),
    }),
    [],
    'closed plugins must not start their ACP servers',
  );

  // 2. Analysis on: only analysis is exposed; generation must not ride along.
  setAnalysis(true);
  assert.deepEqual(surface(), { analysis: true, generation: false, core: true });
  assert.equal(resolveDisabledServerIds(root, 'codex', config).has(ANALYSIS_ID), false);
  assert.equal(resolveDisabledServerIds(root, 'codex', config).has(GENERATION_ID), true);
  const analysisOnly = await resolveAcpMcpServers(root, [ANALYSIS_ID, GENERATION_ID], undefined, {
    mcpSupport: true,
    catId: 'codex',
    capabilitiesConfig: config,
    disabledServerIds: resolveDisabledServerIds(root, 'codex', config),
  });
  assert.deepEqual(
    analysisOnly.map((server) => server.name),
    [analysisName],
  );
  assert.equal(analysisOnly[0].hostSource, 'plugin');

  // 3. Both on.
  const generation = config.capabilities.find((candidate) => candidate.id === GENERATION_ID);
  generation.enabled = true;
  generation.globalEnabled = true;
  assert.deepEqual(surface(), { analysis: true, generation: true, core: true });

  // 4. Analysis off again: generation keeps its own explicit switch.
  setAnalysis(false);
  assert.deepEqual(surface(), { analysis: false, generation: true, core: true });
  const afterReclose = await resolveAcpMcpServers(root, [ANALYSIS_ID, GENERATION_ID], undefined, {
    mcpSupport: true,
    catId: 'codex',
    capabilitiesConfig: config,
    disabledServerIds: resolveDisabledServerIds(root, 'codex', config),
  });
  assert.deepEqual(
    afterReclose.map((server) => server.name),
    [generationName],
  );
});

test('host-owned video review tool is never attributed to a video plugin', () => {
  const config = configOf([
    entry({ id: 'cat-cafe-collab' }),
    videoPlugin(ANALYSIS_ID, 'dev.clowder.video-analysis', true),
  ]);
  const servers = resolveServersForCat(config, 'codex');
  const core = servers.find((server) => server.name === 'cat-cafe-collab');
  assert.equal(core?.source, 'cat-cafe', 'Host tools stay Host-owned');
  assert.equal(
    servers.some((server) => server.name === 'cat_cafe_video_project_command'),
    false,
    'the Host review tool is a tool, never a plugin server',
  );
  assert.equal(servers.find((server) => server.name === ANALYSIS_ID.replaceAll(':', '__'))?.source, 'plugin');
});

test('bootstrap preserves discovery provenance and per-source authorization', async (t) => {
  const root = await tempRoot(t);
  const claudeConfig = join(root, '.mcp.json');
  const codexConfig = join(root, 'codex.toml');
  await writeFile(
    claudeConfig,
    JSON.stringify({
      mcpServers: {
        shared_repl: { command: 'npx', args: ['-y', 'shared-from-claude'] },
        codex_off: { command: 'npx', args: ['-y', 'codex-off-claude'] },
      },
    }),
  );
  await writeFile(
    codexConfig,
    [
      '[mcp_servers.node_repl]',
      'command = "npx"',
      'args = ["-y", "@openai/codex-repl"]',
      '',
      '[mcp_servers.shared_repl]',
      'command = "npx"',
      'args = ["-y", "shared-from-codex"]',
      '',
      '[mcp_servers.codex_off]',
      'command = "npx"',
      'args = ["-y", "codex-off-codex"]',
      'enabled = false',
    ].join('\n'),
  );

  const config = await bootstrapCapabilities(
    root,
    {
      claudeConfig,
      codexConfig,
      geminiConfig: join(root, 'nonexistent.json'),
      kimiConfig: join(root, 'nonexistent-kimi.json'),
    },
    { catCafeRepoRoot: '/fake/root' },
  );
  const nodeRepl = config.capabilities.find((candidate) => candidate.id === 'node_repl');
  assert.ok(nodeRepl, 'bootstrap must retain the discovered server');
  assert.ok(
    ['claude', 'codex'].includes(nodeRepl.discoveredFrom),
    'provenance must survive bootstrap instead of being dropped',
  );
  assert.ok(nodeRepl.sourceVariants?.length, 'launch config must be kept per source');

  const shared = config.capabilities.find((candidate) => candidate.id === 'shared_repl');
  assert.ok(shared);
  const sharedOwners = new Set([shared.discoveredFrom, ...(shared.discoveredFromAliases ?? [])]);
  assert.deepEqual(
    [...sharedOwners].sort(),
    ['claude', 'codex'],
    'same-name discovery keeps both carriers as explicit authorizations',
  );
  assert.deepEqual(shared.sourceVariants?.map((variant) => variant.discoveredFrom).sort(), ['claude', 'codex']);

  // The provenance actually gates per carrier.
  for (const [catId, expected] of [
    ['codex', true],
    ['opus', false],
    ['gemini', false],
  ]) {
    const servers = resolveServersForCat(config, catId);
    assert.equal(
      servers.find((server) => server.name === 'node_repl')?.enabled,
      expected,
      `node_repl enabled for ${catId} must be ${expected}`,
    );
  }

  // Same name, different launch configs: each carrier gets its own source's args.
  for (const [catId, args] of [
    ['codex', ['-y', 'shared-from-codex']],
    ['opus', ['-y', 'shared-from-claude']],
  ]) {
    const sharedServer = resolveServersForCat(config, catId).find((server) => server.name === 'shared_repl');
    assert.equal(sharedServer?.enabled, true, `shared_repl stays available to ${catId}`);
    assert.deepEqual(sharedServer?.args, args, `shared_repl must use ${catId}'s own source config`);
  }

  // A per-source switch is honored: codex disabled it, claude did not.
  assert.equal(
    resolveServersForCat(config, 'codex').find((server) => server.name === 'codex_off')?.enabled,
    false,
    'a source-level disable must not be overridden by the merged base entry',
  );
  assert.equal(
    resolveServersForCat(config, 'opus').find((server) => server.name === 'codex_off')?.enabled,
    true,
    'the other source keeps its own enabled state',
  );
});

test('partial legacy migration keeps the legacy all-in-one intent for optional modules', () => {
  const config = configOf([
    entry({ id: 'cat-cafe', enabled: true, globalEnabled: true, mcpServer: mcp(['index.js']) }),
    entry({ id: 'cat-cafe-collab' }),
  ]);
  const healed = healCatCafeMcpTopology(config, { catCafeRepoRoot: '/fake/root' });
  assert.equal(
    healed.config.capabilities.find((candidate) => candidate.id === 'cat-cafe' && candidate.source === 'cat-cafe'),
    undefined,
    'legacy main is removed',
  );
  for (const id of [...CORE_REQUIRED_SPLIT_IDS, ...OPTIONAL_MODULE_SPLIT_IDS]) {
    assert.equal(
      healed.config.capabilities.find((candidate) => candidate.id === id)?.enabled,
      true,
      `${id} must inherit the legacy main's enabled intent during partial migration`,
    );
  }
});

test('ACP carrier filtering stays consistent with explicit project authorization', async (t) => {
  const root = await tempRoot(t);
  const userProject = join(root, 'user-project');
  await mkdir(userProject, { recursive: true });
  await writeFile(
    join(userProject, '.mcp.json'),
    JSON.stringify({ mcpServers: { node_repl: { command: 'node', args: ['explicit-local.js'] } } }),
  );
  const config = configOf([
    entry({ id: 'cat-cafe-collab' }),
    entry({ id: 'node_repl', source: 'external', discoveredFrom: 'codex' }),
  ]);
  const base = { mcpSupport: true, catId: 'opus', capabilitiesConfig: config };

  // A carrier-blocked whitelist entry is "inactive", not "missing": no throw.
  assert.deepEqual(await resolveAcpMcpServers(root, ['node_repl'], undefined, base), []);
  const allEnabled = await resolveAcpMcpServers(root, [], undefined, base);
  assert.equal(
    allEnabled.some((server) => server.name === 'node_repl'),
    false,
    'the all-enabled path must apply the same carrier guard',
  );

  // An explicit project `.mcp.json` entry with the same name is the user's own
  // authorization and must still be merged.
  const merged = await resolveAcpMcpServers(root, ['node_repl'], userProject, base);
  assert.deepEqual(
    merged.map((server) => server.name),
    ['node_repl'],
  );
  assert.deepEqual(merged[0].args, ['explicit-local.js']);
});

test('upgrade refresh keeps the base carrier launch config when only another source is re-read', () => {
  // Old entry written before per-source variants existed.
  const legacy = entry({
    id: 'shared_repl',
    source: 'external',
    discoveredFrom: 'claude',
    mcpServer: { command: 'npx', args: ['-y', 'base-claude'] },
  });
  const config = configOf([legacy]);
  const tagged = {
    server: { name: 'shared_repl', command: 'npx', args: ['-y', 'codex'], enabled: true, source: 'external' },
    discoveredFrom: 'codex',
    sources: [
      {
        discoveredFrom: 'codex',
        server: { name: 'shared_repl', command: 'npx', args: ['-y', 'codex'], enabled: true, source: 'external' },
      },
    ],
  };
  assert.equal(mergeDiscoveryProvenance(legacy, tagged), true);

  // The base source (claude) is still authorized and falls back to its existing
  // config even though this refresh only carried the codex variant.
  const claudeServer = resolveServersForCat(config, 'opus').find((server) => server.name === 'shared_repl');
  assert.equal(claudeServer?.enabled, true, 'upgrade must not disable the original source');
  assert.deepEqual(claudeServer?.args, ['-y', 'base-claude']);
  const codexServer = resolveServersForCat(config, 'codex').find((server) => server.name === 'shared_repl');
  assert.deepEqual(codexServer?.args, ['-y', 'codex']);
});

test('a source-disabled whitelist entry is inactive, not missing', async (t) => {
  const root = await tempRoot(t);
  const config = configOf([
    entry({
      id: 'node_repl',
      source: 'external',
      discoveredFrom: 'codex',
      sourceVariants: [{ discoveredFrom: 'codex', enabled: false, mcpServer: { command: 'node', args: ['repl.js'] } }],
    }),
  ]);
  assert.deepEqual(
    await resolveAcpMcpServers(root, ['node_repl'], undefined, {
      mcpSupport: true,
      catId: 'codex',
      capabilitiesConfig: config,
    }),
    [],
    'a known but source-disabled server must not abort as if it were absent',
  );
});

test('project mcpServerOverride wins over a per-source launch variant', () => {
  const config = configOf([
    entry({
      id: 'shared_repl',
      source: 'external',
      discoveredFrom: 'codex',
      mcpServer: { command: 'npx', args: ['base'] },
      mcpServerOverride: { command: 'node', args: ['project-override'] },
      sourceVariants: [{ discoveredFrom: 'codex', enabled: true, mcpServer: { command: 'npx', args: ['variant'] } }],
    }),
  ]);
  const server = resolveServersForCat(config, 'codex').find((candidate) => candidate.name === 'shared_repl');
  assert.deepEqual(server?.args, ['project-override']);
});
