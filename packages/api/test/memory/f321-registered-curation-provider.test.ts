import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../helpers/setup-cat-registry.js';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { AgentRegistry } from '../../src/domains/cats/services/agents/registry/AgentRegistry.js';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import type { AgentSessionProvider } from '../../src/domains/cats/services/agents/session-contract/types.js';
import type { AgentService } from '../../src/domains/cats/services/types.js';
import { resolveRuntimeCurationProvider } from '../../src/domains/memory/curation-provider.js';

const ref = { pluginId: 'fixture.agent-codex', contributionId: 'codex' };
const providerRef = 'plugin:fixture.agent-codex/codex';
const id = createCatId('f321-windows-curator');

test(
  'the Windows curator fails closed without a live binding and admitted read-only context',
  { skip: process.platform !== 'win32' },
  () => {
    const codex = catRegistry.tryGet('codex')?.config;
    assert.ok(codex);
    const role = {
      ...codex,
      id,
      configurationSource: 'native_tool' as const,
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
    let supportsReadOnly = false;
    const concrete: AgentService = {
      invoke() {
        assert.fail('provider selection must not send a turn');
      },
      supportsToolExecutionPolicy: (policy) => supportsReadOnly && policy.mode === 'read_only',
    };
    const provider = {
      hostService: () => concrete,
      bindHostService(service: AgentService): AgentSessionProvider | undefined {
        return service === concrete ? provider : undefined;
      },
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

    supportsReadOnly = true;
    assert.throws(resolve, /curation_background_session_unavailable/u);
    retire();
    assert.throws(resolve, /session_implementation_unavailable/u);
  },
);
