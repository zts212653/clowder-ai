import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../dist/domains/plugin/bundled-plugin-definitions.js';
import { createAgentAdapterV2SessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-session-provider.js';
import { createAgentAdapterSessionProvider } from '../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import { packageCapabilityRejection } from '../dist/domains/plugin/package-capability-admission.js';

const catId = 'claude-narration-fixture';
const summary = '检查了路径。\n@codex 这行是客户端摘要。';
const answer = '这是模型写出的答复。';

const claude = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === 'official.agent-claude-code');

test('stock Claude and Claude with declared provider summaries both pass package admission', () => {
  assert.ok(claude);
  const prior = claude.producer.adapterDeclaration;
  const next = {
    ...prior,
    adapters: prior.adapters.map((entry) => ({
      ...entry,
      capabilities: { ...entry.capabilities, providerSummary: true },
    })),
  };
  assert.equal(packageCapabilityRejection(claude.manifest, undefined, process.cwd(), prior), undefined);
  assert.equal(packageCapabilityRejection(claude.manifest, undefined, process.cwd(), next), undefined);
});

for (const [name, provider] of [
  ['native', createAgentAdapterSessionProvider],
  [
    'V2',
    (invoke, lifetime, capabilities) =>
      createAgentAdapterV2SessionProvider(invoke, lifetime, false, catId, undefined, capabilities),
  ],
]) {
  for (const declared of [true, false]) {
    test(`${name} adapter ${declared ? 'retains declared' : 'rejects undeclared'} provider-summary provenance`, async (t) => {
      async function invoke(action) {
        if (action === 'describe') return { title: 'Claude narration fixture' };
        if (action === 'openSession')
          return { ok: true, binding: { state: 'bound', nativeSessionId: 'fixture-native' } };
        if (action === 'release') return { ok: true };
        assert.equal(action, 'startTurn');
        return (async function* () {
          yield { type: 'provider_summary', text: summary };
          yield { type: 'output', text: answer };
          yield { type: 'done', outcome: 'completed' };
        })();
      }
      const bridge = new AgentSessionBridgeService({
        catId,
        provider: provider(invoke, new AbortController().signal, { declaresProviderSummary: declared }),
        resolveHostSession: () => ({ sessionId: 'fixture-host' }),
      });
      t.after(() => bridge.releaseAll('fixture ended'));
      const messages = await Array.fromAsync(bridge.invoke('fixture', { invocationId: 'fixture-turn' }));
      if (declared) {
        const rows = messages.filter(({ type }) => type === 'text');
        assert.deepEqual(
          rows.map(({ content, textSource }) => [content, textSource]),
          [
            [summary, 'provider_summary'],
            [answer, undefined],
          ],
        );
        assert.equal(messages.at(-1)?.providerOutcome, 'completed');
      } else {
        assert.deepEqual(
          messages.map(({ type }) => type),
          ['error', 'done'],
        );
        assert.equal(messages[0].errorCode, 'session_contract_failed');
      }
    });
  }
}
