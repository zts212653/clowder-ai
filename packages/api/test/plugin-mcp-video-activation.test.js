import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveServersForCat } from '../dist/config/capabilities/capability-orchestrator.js';
import {
  invocationPluginMcpIssues,
  withInvocationPluginMcpView,
} from '../dist/config/capabilities/invocation-plugin-mcp-view.js';

/**
 * Activation on/off loop for the two video plugin MCP contributions.
 *
 * The fake view below is the same Host-owned activation projection that real
 * plugin inventory feeds at invocation time (`isCurrent` = activation still
 * current). Toggling it exercises the production exposure path end to end:
 * policy projection -> server descriptor -> disabled-id gate used by tools/call.
 */

const ANALYSIS = {
  capabilityId: 'plugin:dev.clowder.video-analysis:video-analysis-toolset',
  pluginId: 'dev.clowder.video-analysis',
};
const GENERATION = {
  capabilityId: 'plugin:dev.clowder.video-generation:video-generation-toolset',
  pluginId: 'dev.clowder.video-generation',
};

const encoded = (capabilityId) => capabilityId.replaceAll(':', '__');
const config = () => ({ version: 2, capabilities: [] });
const member = (root, cat = 'codex') => ({ kind: 'member', projectRoot: root, memberCatId: cat });

function activationEntry({ capabilityId, pluginId }, current) {
  return {
    capabilityId,
    pluginId,
    installationPolicy: { id: capabilityId, type: 'mcp', source: 'plugin', pluginId, enabled: true },
    policySourceRef: `plugin-activation:${pluginId}-instance:1`,
    server: {
      command: 'node',
      args: [`/${pluginId}.mjs`],
      env: {},
      transport: 'stdio',
      workingDir: '/plugins',
    },
    isCurrent: () => current.value,
  };
}

function viewFor(root, analysisOn, generationOn) {
  const analysis = { value: analysisOn };
  const generation = { value: generationOn };
  return {
    root,
    analysis,
    generation,
    view: {
      localCapabilityRoot: root,
      entries: [activationEntry(ANALYSIS, analysis), activationEntry(GENERATION, generation)],
    },
  };
}

async function rootFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'video-mcp-activation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  await writeFile(join(root, '.cat-cafe/capabilities.json'), JSON.stringify(config()));
  return root;
}

/** Run one invocation-shaped read under the activation projection. */
function readSurface(root, fixture) {
  return withInvocationPluginMcpView(
    () => ({
      servers: resolveServersForCat(config(), 'codex'),
      issues: invocationPluginMcpIssues(),
    }),
    fixture.view,
    member(root),
  );
}

function names(surface) {
  return surface.servers.map((server) => server.name).sort();
}

function unavailable(surface, capabilityId) {
  return surface.issues.some(
    (issue) => issue.capabilityId === capabilityId && issue.reasonCode === 'plugin_activation_unavailable',
  );
}

test('each video contribution walks off -> on -> on -> off without disturbing the other', async (t) => {
  const root = await rootFixture(t);
  const fixture = viewFor(root, false, false);

  // 1. Both activations absent: zero server exposure, both rejected as unavailable.
  let surface = readSurface(root, fixture);
  assert.deepEqual(names(surface), []);
  assert.equal(unavailable(surface, ANALYSIS.capabilityId), true);
  assert.equal(unavailable(surface, GENERATION.capabilityId), true);

  // 2. Analysis activation appears: only analysis is exposed.
  fixture.analysis.value = true;
  surface = readSurface(root, fixture);
  assert.deepEqual(names(surface), [encoded(ANALYSIS.capabilityId)]);
  assert.equal(unavailable(surface, ANALYSIS.capabilityId), false);
  assert.equal(unavailable(surface, GENERATION.capabilityId), true);

  // 3. Both activations current.
  fixture.generation.value = true;
  surface = readSurface(root, fixture);
  assert.deepEqual(names(surface), [encoded(ANALYSIS.capabilityId), encoded(GENERATION.capabilityId)]);
  assert.equal(surface.issues.length, 0);

  // 4. Analysis deactivated again: the old tool name is rejected, generation keeps working.
  fixture.analysis.value = false;
  surface = readSurface(root, fixture);
  assert.deepEqual(names(surface), [encoded(GENERATION.capabilityId)]);
  assert.equal(
    unavailable(surface, ANALYSIS.capabilityId),
    true,
    'a deactivated contribution must be rejected if its old name is called',
  );
  assert.equal(unavailable(surface, GENERATION.capabilityId), false);

  // 5. Generation off too, and analysis back on: independent switches, no residue.
  fixture.generation.value = false;
  fixture.analysis.value = true;
  surface = readSurface(root, fixture);
  assert.deepEqual(names(surface), [encoded(ANALYSIS.capabilityId)]);
  assert.equal(unavailable(surface, GENERATION.capabilityId), true);
});

test('video activation exposure respects the member and project boundary', async (t) => {
  const root = await rootFixture(t);
  const otherRoot = await rootFixture(t);
  const fixture = viewFor(root, true, true);

  // Another project root cannot consume this Host activation projection.
  const otherProject = withInvocationPluginMcpView(
    () => resolveServersForCat(config(), 'codex'),
    fixture.view,
    member(otherRoot, 'codex'),
  );
  assert.deepEqual(otherProject, []);

  // A different member than the scope owner cannot consume it either.
  const otherMember = withInvocationPluginMcpView(
    () => resolveServersForCat(config(), 'opus'),
    fixture.view,
    member(root, 'codex'),
  );
  assert.deepEqual(otherMember, []);

  // The owning member still sees both contributions.
  assert.equal(readSurface(root, fixture).servers.length, 2);
});
