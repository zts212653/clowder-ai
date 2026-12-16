import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { createCodexAppServerTransport } from '../dist/config/native-accounts/codex-app-server-session.js';
import { AgentRegistry } from '../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../dist/domains/plugin/bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../dist/domains/plugin/bundled-plugin-definitions.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createRoutedManagedMemberDelivery } from '../dist/domains/plugin/host-surface/conversation/declared-managed-member-schedules.js';
import { createWorkspaceIndependentMemberEligibility } from '../dist/domains/plugin/host-surface/conversation/workspace-independent-member.js';

function fixture() {
  const registry = new AgentRegistry();
  const configs = new Map();
  const roster = {};
  const register = (id, clientId, provider, carrier, freshnessCarrier) => {
    configs.set(id, { id, clientId });
    registry.register(id, {
      contextCapability: () => ({ provider, carrier }),
      ...(freshnessCarrier ? { freshnessCarrierCapability: () => ({ carrier: freshnessCarrier }) } : {}),
    });
    roster[id] = { available: true, lead: false, roles: ['assistant'], family: 'irrelevant' };
  };
  const eligible = createWorkspaceIndependentMemberEligibility({
    agentRegistry: registry,
    getConfig: (id) => configs.get(id),
  });
  return { registry, configs, roster, register, eligible };
}

describe('memory clerk execution admission', () => {
  for (const [pluginId, contributionId, carrier, replacementCarrier, legacyRef, expected] of [
    ['official.agent-codex', 'codex', 'cli', 'app_server', 'plugin:official.agent-codex/codex-app-server', true],
    ['official.agent-codex', 'codex', 'app_server', 'cli', 'plugin:official.agent-codex/codex-app-server', true],
    ['official.agent-claude-code', 'claude-code', 'cli', 'sdk', 'plugin:official.agent-claude-code/claude-sdk', true],
    ['official.agent-claude-code', 'claude-code', 'sdk', 'cli', 'plugin:official.agent-claude-code/claude-sdk', true],
    ['official.agent-agy', 'agy', 'cli', 'acp', undefined, false],
    ['official.agent-agy', 'agy', 'acp', 'cli', undefined, false],
  ]) {
    it(`qualifies the current official registration for ${contributionId}/${carrier} without launching it`, async (t) => {
      const { manifest, producer } = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === pluginId);
      const declaration = producer.adapterDeclaration.adapters.find(({ id }) => id === contributionId);
      assert.ok(declaration);
      assert.ok(declaration.carriers.includes(carrier));
      if (legacyRef) assert.ok(declaration.legacyRefs?.includes(legacyRef));
      if (contributionId === 'codex')
        assert.ok(declaration.legacyRefs?.includes('plugin:local.agent-codex-app-server-candidate/codex-app-server'));
      if (contributionId === 'claude-code')
        assert.ok(declaration.legacyRefs?.includes('plugin:local.agent-claude-code-sdk-candidate/claude-sdk'));
      const { packageDigest } = BUNDLED_PACKAGE_ARCHIVES[pluginId];
      const lifetime = new AbortController();
      let launches = 0;
      const forbidden = () => {
        launches++;
        assert.fail('Eligibility must not invoke a Worker or start a model');
      };
      const codex = createCodexAppServerTransport();
      const access = createAgentAdapterV2Access(
        {},
        {
          agentAdapterV2: () => producer.adapterDeclaration,
          operationActivationSignal: () => lifetime.signal,
          invoke: forbidden,
        },
        codex,
      );
      const sessions = new SessionImplementationRegistry();
      const release = access.registerSession(
        {
          instance: {
            pluginId,
            pluginInstanceId: 'memory-clerk-fixture',
            packageDigest,
            lifecycleState: 'installed',
            activationState: 'enabled',
            runtimeState: 'healthy',
            lifecycleRevision: 1,
          },
          packageRecord: {
            pluginId,
            version: manifest.version,
            packageState: 'installed',
            manifest,
            packageDigest,
            provenance: {
              kind: 'catalog',
              catalogId: pluginId,
              packageName: producer.packageName,
              dependencyClosure: 'shipped',
            },
          },
        },
        sessions,
      );
      const ref = { pluginId, contributionId };
      assert.ok(sessions.has(ref));
      const catId = `official-test-member-${contributionId}-${carrier}`;
      const service = new RegisteredSessionAgentService({
        catId,
        ref,
        registry: sessions,
        metadata: { provider: declaration.clientId, model: 'fixture-model' },
      });
      const f = fixture();
      const config = { id: catId, clientId: declaration.clientId, carrier };
      const originalTryGet = catRegistry.tryGet.bind(catRegistry);
      t.mock.method(catRegistry, 'tryGet', (id) =>
        id === catId ? { config: f.configs.get(catId) } : originalTryGet(id),
      );
      f.configs.set(catId, config);
      f.registry.register(catId, service);
      const context = service.contextCapability?.();
      if (contributionId === 'codex' && carrier === 'cli') {
        assert.equal(context?.provider, 'openai');
        assert.equal(context?.carrier, 'exec_json');
        assert.equal(context?.authoritativeUsage, true);
      } else {
        assert.equal(context, undefined, 'do not infer context telemetry from a registration');
      }
      assert.equal(f.eligible(catId), expected);
      f.configs.set(catId, { ...config, carrier: replacementCarrier });
      assert.equal(
        f.eligible(catId),
        expected,
        'both declared carriers remain valid for the same canonical contribution',
      );
      f.configs.set(catId, { ...config, carrier: 'undeclared-carrier' });
      assert.equal(f.eligible(catId), false, 'do not act with an undeclared carrier binding');
      f.configs.set(catId, { ...config, clientId: 'other-client' });
      assert.equal(f.eligible(catId), false, 'do not act with a stale role binding');
      f.configs.set(catId, config);
      lifetime.abort();
      assert.equal(f.eligible(catId), false, 'do not act during registration teardown');
      await release();
      assert.equal(f.eligible(catId), false);
      assert.equal(launches, 0);
    });
  }

  it('uses actual registered carriers, including AGY native/ACP, OpenCode, unknown and replaced implementations', () => {
    const f = fixture();
    f.register('native', 'google', 'google', 'agy_stream_json', 'agy_stream_json');
    f.register('bridge', 'anthropic', 'anthropic', 'acp', 'agy_acp');
    f.register('open', 'opencode', 'opencode', 'acp', 'other');
    f.register('renamed-member', 'openai', 'codex', 'app_server');
    f.register('background', 'anthropic', 'claude', 'bg');
    f.register('unknown', 'openai', 'unknown', 'unknown');
    for (const id of ['native', 'bridge', 'open', 'unknown', 'missing']) assert.equal(f.eligible(id), false, id);
    assert.equal(f.eligible('renamed-member'), true);
    assert.equal(f.eligible('background'), true);
    f.registry.get('renamed-member').freshnessCarrierCapability = () => ({ carrier: 'agy_acp' });
    assert.equal(f.eligible('renamed-member'), false, 'do not cache a prior carrier choice');
    f.registry.get('background').implementationSnapshot = () => ({ clientId: 'google' });
    assert.equal(f.eligible('background'), false, 'stale config/service pairing is not executable');
  });

  it('generic delivery exposes eligible members and rechecks the registered runtime when preflight settles', async () => {
    const f = fixture();
    f.register('available', 'openai', 'codex', 'app_server');
    f.register('unsupported', 'google', 'google', 'agy_stream_json', 'agy_stream_json');
    const started = Promise.withResolvers();
    const allowed = Promise.withResolvers();
    const delivery = createRoutedManagedMemberDelivery({
      channel: 'operations',
      idempotencyNamespace: 'fixture:',
      eligible: f.eligible,
      candidates: () =>
        ['available', 'unsupported'].map((catId) => ({ catId, roles: ['assistant'], lead: false, scarce: false })),
      admitRoute: async () => {
        started.resolve();
        return allowed.promise;
      },
    });
    assert.deepEqual(
      delivery.listCandidates().map(({ catId }) => catId),
      ['available'],
    );
    assert.equal(await delivery.admitMember('unsupported'), false);
    const preflight = delivery.admitMember('available');
    await started.promise;
    f.registry.get('available').freshnessCarrierCapability = () => ({ carrier: 'agy_acp' });
    allowed.resolve(true);
    assert.equal(await preflight, false);
  });
});
