import assert from 'node:assert/strict';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { kimiNativeMemberPreparation } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { resolveRuntimeMemberSessionRef } from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { setupBundledOfficialAgentRuntime } from './bundled-official-agent-runtime.js';

/** Build the current Kimi member without opening a native process or invoking a model. */
export async function setupBundledKimiMember(t, { catId = 'bundled-kimi-fixture' } = {}) {
  const ref = resolveRuntimeMemberSessionRef({ clientId: 'kimi', carrier: 'cli' });
  assert.deepEqual(ref, { pluginId: 'official.agent-kimi', contributionId: 'kimi' });
  const bundle = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.equal(bundle.registry.has(ref), true);
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry: bundle.registry,
    ...kimiNativeMemberPreparation(catId),
  });
  return { ...bundle, catId, service };
}
