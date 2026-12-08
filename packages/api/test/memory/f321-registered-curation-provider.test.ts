import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../helpers/setup-cat-registry.js';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { AgentRegistry } from '../../src/domains/cats/services/agents/registry/AgentRegistry.js';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { InMemoryTurnExecutionStore } from '../../src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { canSelectLunaCurator, resolveRuntimeCurationProvider } from '../../src/domains/memory/curation-provider.js';
import { codexAdapter } from '../../src/domains/plugin/declared/agent-adapter-official-clients.js';

const ref = { pluginId: 'fixture.agent-codex', contributionId: 'codex' };
const providerRef = 'plugin:fixture.agent-codex/codex';
const officialAppServer = { pluginId: codexAdapter.pluginId, contributionId: 'codex-app-server' };
const id = createCatId('f321-windows-curator');

test('registry binding is required on both Windows and Unix before reading any account', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(descriptor);
  const agents = new AgentRegistry();
  try {
    for (const platform of ['win32', 'darwin', 'linux']) {
      Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
      assert.throws(
        () => resolveRuntimeCurationProvider(process.cwd(), 'curator-no-assignment', agents),
        /curation_plugin_binding_required/u,
        platform,
      );
    }
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('the curator fails closed without a live binding and admitted read-only context', () => {
  const codex = catRegistry.tryGet('codex')?.config;
  assert.ok(codex);
  const role = {
    ...codex,
    id,
    configurationSource: 'native_tool' as const,
    carrier: 'app_server' as const,
    accountRef: undefined,
    agentProvider: undefined as string | undefined,
  };
  catRegistry.register(id, role);
  const agents = new AgentRegistry();
  agents.register(id, {
    invoke() {
      assert.fail('must never dispatch to the legacy service');
    },
  });
  const resolve = () => resolveRuntimeCurationProvider(process.cwd(), id, agents);

  assert.throws(resolve, /curation_plugin_binding_required/u);
  role.agentProvider = providerRef;
  assert.throws(resolve, /curation_plugin_binding_required/u);
  agents.markUnavailable(id, { code: 'AGENT_PLUGIN_BINDING_REQUIRED', message: 'fixture missing plugin' });
  assert.throws(resolve, /fixture missing plugin/u);

  const implementations = new SessionImplementationRegistry();
  agents.register(
    id,
    new RegisteredSessionAgentService({
      catId: id,
      ref: { ...ref, contributionId: 'other' },
      registry: implementations,
    }),
  );
  assert.throws(resolve, /curation_plugin_binding_required/u);
  agents.markUnavailable(id, { code: 'AGENT_PLUGIN_BINDING_REQUIRED', message: 'fixture replacing plugin' });
  agents.register(id, new RegisteredSessionAgentService({ catId: id, ref, registry: implementations }));
  assert.throws(resolve, /session_implementation_unavailable/u);
  const provider = {
    async openSession() {
      assert.fail('provider selection must not launch a process');
    },
    async startTurn() {
      assert.fail('provider selection must not launch a process');
    },
    async input() {
      assert.fail('no input expected');
    },
    async cancelTurn() {
      assert.fail('no turn expected');
    },
    async release() {
      return { ok: true as const };
    },
    capabilities() {
      assert.fail('no session expected');
    },
  };
  const retire = implementations.register(ref, () => provider, 'approved-fixture-revision');
  assert.throws(resolve, /curation_read_only_agent_unavailable/u);

  agents.markUnavailable(id, { code: 'AGENT_PLUGIN_BINDING_REQUIRED', message: 'fixture replacing plugin' });
  agents.register(
    id,
    new RegisteredSessionAgentService({
      catId: id,
      ref,
      registry: implementations,
      nativePreparation: { supportsToolExecutionPolicy: (policy) => policy.mode === 'read_only' },
    }),
  );
  assert.throws(resolve, /curation_background_session_unavailable/u);
  retire();
  assert.throws(resolve, /session_implementation_unavailable/u);

  role.agentProvider = undefined;
  agents.markUnavailable(id, { code: 'AGENT_PLUGIN_BINDING_REQUIRED', message: 'fixture replacing plugin' });
  agents.register(
    id,
    new RegisteredSessionAgentService({ catId: id, ref: officialAppServer, registry: implementations }),
  );
  const stopOfficial = implementations.register(officialAppServer, () => ({
    ...provider,
    memoryCuration: true,
    windowsProviderHosts: true,
  }));
  assert.equal(canSelectLunaCurator(process.cwd(), id, agents), true);
  assert.throws(resolve, /curation_background_session_unavailable/u);
  const readOpeningCapsule = async (owner: string) => {
    assert.equal(owner, 'fixture-owner');
    return null;
  };
  const curator = resolveRuntimeCurationProvider(
    process.cwd(),
    id,
    agents,
    {
      ownerUserId: 'fixture-owner',
      sourceThreadId: 'fixture-thread',
      purpose: 'recall',
      executions: new InMemoryTurnExecutionStore(),
    },
    readOpeningCapsule,
  );
  assert.equal(curator.readOpeningCapsule, readOpeningCapsule);
  stopOfficial();
  assert.equal(canSelectLunaCurator(process.cwd(), id, agents), false);
});
