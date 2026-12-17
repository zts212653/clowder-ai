import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAgentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { createCodexAppServerTransport } from '../../../dist/config/native-accounts/codex-app-server-session.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../../dist/domains/plugin/bundled-plugin-definitions.js';
import {
  officialAgentBindings,
  resolveRuntimeMemberSessionRef,
} from '../../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

test(
  'verified packaged catalog inputs follow each tool home and the exact Claude workspace',
  { timeout: 60_000 },
  async (t) => {
    // V5 folded the old per-carrier contributions into canonical adapters. Keep the old official and
    // local-candidate entry refs covered through the real declarations and their matching carriers.
    for (const [pluginId, canonicalId, clientId, legacyRef, localRef, wrongCarrier] of [
      [
        'official.agent-codex',
        'codex',
        'openai',
        'plugin:official.agent-codex/codex-app-server',
        'plugin:local.agent-codex-app-server-candidate/codex-app-server',
        'sdk',
      ],
      [
        'official.agent-claude-code',
        'claude-code',
        'anthropic',
        'plugin:official.agent-claude-code/claude-sdk',
        'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
        'app_server',
      ],
    ]) {
      const bundle = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === pluginId);
      assert.ok(bundle);
      const adapter = bundle.producer.adapterDeclaration.adapters.find(({ id }) => id === canonicalId);
      assert.ok(adapter);
      assert.ok(adapter.legacyRefs?.includes(legacyRef));
      assert.ok(adapter.legacyRefs?.includes(localRef));
      const canonical = { pluginId, contributionId: canonicalId };
      assert.equal(officialAgentBindings.metadata(legacyRef), officialAgentBindings.metadata(canonical));
      assert.equal(officialAgentBindings.metadata(localRef), officialAgentBindings.metadata(canonical));
      for (const carrier of adapter.carriers) {
        assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId, carrier, agentProvider: legacyRef }), canonical);
        assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId, carrier, agentProvider: localRef }), canonical);
      }
      assert.deepEqual(resolveRuntimeMemberSessionRef({ clientId, carrier: wrongCarrier, agentProvider: legacyRef }), {
        pluginId: '!invalid',
        contributionId: '!invalid',
      });
    }
    const refs = [
      { pluginId: 'official.agent-codex', contributionId: 'codex' },
      { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' },
      { pluginId: 'official.agent-kimi', contributionId: 'kimi' },
    ];
    const codexAppServer = createCodexAppServerTransport();
    const { runtime, projectRoot } = await setupBundledOfficialAgentRuntime(
      t,
      [...new Set(refs.map(({ pluginId }) => pluginId))],
      { resolveAgentAdapterV2Transport: codexAppServer },
    );
    const homes = Object.fromEntries(
      await Promise.all(
        ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME'].map(async (key) => {
          const previous = process.env[key];
          const home = join(projectRoot, key);
          await mkdir(home);
          process.env[key] = home;
          t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
          });
          return [key, home];
        }),
      ),
    );
    const catalogGenerations = (workspace = projectRoot) =>
      Promise.all(refs.map((ref) => runtime.agentAdaptersV2.catalogGeneration(ref, workspace)));
    const initial = await catalogGenerations();
    for (const [i, generation] of initial.entries()) {
      assert.match(generation, /^\[.*\]:[a-f0-9]{64}$/, refs[i].contributionId);
      assert.doesNotMatch(generation, /official-agent-worker-test-|config\.toml|settings\.json|auth\.json/);
    }

    await writeFile(join(homes.CODEX_HOME, 'auth.json'), '{"token":"synthetic-fixture"}');
    const codexUpdated = await catalogGenerations();
    assert.deepEqual(
      codexUpdated.map((generation, i) => generation !== initial[i]),
      [true, false, false],
    );

    const workspaceSettings = join(projectRoot, '.claude');
    await mkdir(workspaceSettings);
    await writeFile(join(workspaceSettings, 'settings.local.json'), '{"model":"fixture-model"}');
    const claudeUpdated = await catalogGenerations();
    assert.deepEqual(
      claudeUpdated.map((generation, i) => generation !== codexUpdated[i]),
      [false, true, false],
    );
    const otherWorkspace = join(projectRoot, 'other-workspace');
    await mkdir(otherWorkspace);
    const other = await catalogGenerations(otherWorkspace);
    assert.deepEqual(
      other.map((generation, i) => generation !== claudeUpdated[i]),
      [false, true, false],
    );

    process.env.KIMI_CODE_HOME = otherWorkspace;
    const kimiUpdated = await catalogGenerations();
    assert.deepEqual(
      kimiUpdated.map((generation, i) => generation !== claudeUpdated[i]),
      [false, false, true],
    );
    assert.doesNotMatch(kimiUpdated[2], /other-workspace/);

    process.env.CODEX_HOME = 'relative-catalog-home';
    const ambiguous = await catalogGenerations();
    assert.deepEqual(
      ambiguous.map((generation) => generation.startsWith('uncached:')),
      [true, false, false],
    );
    assert.doesNotMatch(ambiguous[0], /relative-catalog-home/);
  },
);

test('catalog config declarations require a bounded relative input and a catalog operation', () => {
  const entry = {
    id: 'fixture',
    clientId: 'kimi',
    carriers: ['acp'],
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'catalog'],
  };
  const result = (fields) => parseAgentAdapterDeclaration({ protocolVersion: 2, adapters: [{ ...entry, ...fields }] });
  assert.equal(result({ catalogConfigInputs: [{ path: '.tool/settings.toml' }] }).success, true);
  for (const catalogConfigInputs of [
    [],
    Array.from({ length: 9 }, () => ({ path: 'settings.toml' })),
    [{ path: '../config.toml' }],
    [{ path: 'C:/config.toml' }],
    [{ path: 'nested\\config.toml' }],
    [{ home: { directory: '..', overrideEnv: 'HOME' }, path: 'config.toml' }],
  ]) {
    assert.equal(result({ catalogConfigInputs }).success, false);
  }
  assert.equal(
    result({ operations: entry.operations.slice(0, -1), catalogConfigInputs: [{ path: 'config.toml' }] }).success,
    false,
  );
});
