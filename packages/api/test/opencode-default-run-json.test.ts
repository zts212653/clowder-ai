import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionImplementationRegistry } from '../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';

const member = {
  clientId: 'opencode',
  carrier: 'cli',
  configurationSource: 'native_tool',
  mcpSupport: false,
} as const;
const archive = { pluginId: 'official.agent-opencode', contributionId: 'opencode' };

for (const [settings, description] of [
  [member, 'no saved model'],
  [{ ...member, defaultModel: '' }, 'an empty model'],
  [{ ...member, defaultModel: 'qa/fixture' }, 'an explicit model'],
] as const) {
  test('ordinary OpenCode with ' + description + ' chooses the archive even while the plugin is missing', () => {
    const selected = resolveRuntimeMemberSessionRef(settings);
    assert.deepEqual(selected, archive);

    const registry = new SessionImplementationRegistry();
    const service = selectSessionAgentService(
      selected,
      (ref) => new RegisteredSessionAgentService({ catId: 'old-opencode', registry, ref }),
      () => assert.fail('The legacy Host must stay idle when the default plugin is unavailable'),
    );
    const readOnly = { mode: 'read_only', replayDeniedToolNames: [] } as const;
    assert.notEqual(service.supportsToolExecutionPolicy?.(readOnly), true);
    assert.throws(() => service.implementationSnapshot(), /session_implementation_unavailable/);
    const stop = registry.register(archive, () => ({}) as never);
    const pinned = service.forInvocation();
    assert.equal(pinned.implementationSnapshot?.().key, 'plugin:official.agent-opencode/opencode');
    stop();
    assert.throws(() => pinned.implementationSnapshot?.(), /session_implementation_unavailable/);
    assert.throws(() => service.forInvocation().implementationSnapshot?.(), /session_implementation_unavailable/);
    assert.notEqual(service.supportsToolExecutionPolicy?.(readOnly), true);
  });
}

test('explicit carriers, unsafe configuration and unavailable choices stay on the selected contract', () => {
  const acp = { pluginId: 'official.agent-opencode', contributionId: 'opencode' };
  const acpRef = 'plugin:official.agent-opencode/opencode';
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...member, carrier: 'acp' }, undefined, acpRef), acp);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...member, carrier: 'acp' }), acp);
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({
      ...member,
      agentProvider: 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json',
    }),
    archive,
  );
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({
      ...member,
      agentProvider: 'plugin:official.agent-opencode/opencode-run-json',
    }),
    archive,
  );
  assert.equal(resolveRuntimeMemberSessionRef({ ...member, agentProvider: null }), undefined);
  assert.equal(resolveRuntimeMemberSessionRef({ ...member, agentProvider: null }, acp), undefined);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...member, carrier: 'acp' }, acp), acp);
  assert.deepEqual(resolveRuntimeMemberSessionRef(member, acp), archive);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...member, carrier: 'sdk' }, acp), {
    pluginId: '!invalid',
    contributionId: '!invalid',
  });
  const unsupported = { ...member, mcpSupport: true };
  assert.deepEqual(resolveRuntimeMemberSessionRef(unsupported), archive);
});
