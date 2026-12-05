import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveServersForCat } from '../dist/config/capabilities/capability-orchestrator.js';
import {
  invocationPluginMcpIssues,
  withInvocationPluginMcpView,
} from '../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { resolveDisabledServerIds } from '../dist/domains/cats/services/agents/providers/acp/acp-mcp-resolver.js';
import { fixture } from './helpers/native-plugin-launch-fixture.js';

const ANALYSIS_PLUGIN = 'dev.clowder.video-analysis';
const GENERATION_PLUGIN = 'dev.clowder.video-generation';
const ANALYSIS_INSTANCE = 'instance-a';
const GENERATION_INSTANCE = 'instance-b';
const analysisId = `plugin:${ANALYSIS_PLUGIN}:native`;
const generationId = `plugin:${GENERATION_PLUGIN}:native`;
const encoded = (capabilityId) => capabilityId.replaceAll(':', '__');

function config() {
  return {
    version: 2,
    capabilities: [ANALYSIS_PLUGIN, GENERATION_PLUGIN].map((pluginId) => ({
      id: `plugin:${pluginId}:native`,
      type: 'mcp',
      source: 'plugin',
      pluginId,
      enabled: true,
      mcpServer: { command: 'node', args: [`/${pluginId}.mjs`] },
    })),
  };
}

async function addGenerationPlugin(f) {
  const pluginId = GENERATION_PLUGIN;
  const digest = `sha512-${Buffer.alloc(64, 9).toString('base64')}`;
  const manifest = structuredClone(f.packageRecord.manifest);
  manifest.pluginId = pluginId;
  f.snapshot.packages.push({
    ...structuredClone(f.packageRecord),
    pluginId,
    packageDigest: digest,
    manifest,
    packageState: 'installed',
  });
  f.snapshot.instances.push({
    ...structuredClone(f.instance),
    pluginInstanceId: GENERATION_INSTANCE,
    pluginId,
    packageDigest: digest,
  });
  await f.router.start(GENERATION_INSTANCE);
}

function readSurface(f, view) {
  return withInvocationPluginMcpView(
    () => {
      const servers = resolveServersForCat(config(), 'codex');
      return {
        active: servers
          .filter((server) => server.enabled)
          .map((server) => server.name)
          .sort(),
        servers,
        disabled: resolveDisabledServerIds(view.localCapabilityRoot, 'codex', config()),
        issues: invocationPluginMcpIssues(),
      };
    },
    view,
    { kind: 'member', projectRoot: view.localCapabilityRoot, memberCatId: 'codex' },
  );
}

test('isolated inventory start/stop drives both video contributions and old-name rejection', async (t) => {
  const f = await fixture(t, { persistCapabilities: false });
  // Reuse the real carrier/inventory fixture as the analysis plugin instance.
  f.instance.pluginId = ANALYSIS_PLUGIN;
  f.packageRecord.pluginId = ANALYSIS_PLUGIN;
  f.packageRecord.manifest.pluginId = ANALYSIS_PLUGIN;
  await f.ready();
  await addGenerationPlugin(f);
  assert.ok(ANALYSIS_INSTANCE && GENERATION_INSTANCE);

  // 1. Both inventory activations are enabled and started: both are exposed.
  let view = await f.router.resolveMemberMcpView();
  let surface = readSurface(f, view);
  assert.deepEqual(surface.active, [encoded(analysisId), encoded(generationId)]);

  // 2. Stop the analysis activation: its server is hidden and its old name is
  // rejected by the disabled-id gate, while the generation contribution keeps
  // working on the same Host runtime.
  await f.router.stop(ANALYSIS_INSTANCE);
  view = await f.router.resolveMemberMcpView();
  surface = readSurface(f, view);
  assert.deepEqual(surface.active, [encoded(generationId)]);
  assert.equal(surface.servers.find((server) => server.name === encoded(analysisId))?.enabled, false);
  assert.equal(surface.disabled.has(analysisId), true, 'a stopped contribution must reject its old tool name');
  assert.equal(surface.disabled.has(generationId), false);

  // 3. Restart analysis: both are available again.
  await f.router.start(ANALYSIS_INSTANCE);
  view = await f.router.resolveMemberMcpView();
  surface = readSurface(f, view);
  assert.deepEqual(surface.active, [encoded(analysisId), encoded(generationId)]);

  // 4. Stop both: zero exposure, both old names rejected.
  await f.router.stop(ANALYSIS_INSTANCE);
  await f.router.stop(GENERATION_INSTANCE);
  view = await f.router.resolveMemberMcpView();
  surface = readSurface(f, view);
  assert.deepEqual(surface.active, []);
  assert.equal(surface.disabled.has(analysisId), true);
  assert.equal(surface.disabled.has(generationId), true);
});
