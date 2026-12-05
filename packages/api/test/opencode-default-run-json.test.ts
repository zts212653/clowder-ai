import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionImplementationRegistry } from '../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  openCodeDataAuthority,
  usesDefaultOpenCodeRunJson,
} from '../src/domains/plugin/declared/agent-adapter-native/opencode-run-json-role.js';
import { resolveRuntimeMemberSessionRef } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';

const member = {
  clientId: 'opencode',
  carrier: 'cli',
  configurationSource: 'native_tool',
  mcpSupport: false,
} as const;
const archive = { pluginId: 'official.agent-opencode', contributionId: 'opencode-run-json' };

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
    assert.equal(pinned.implementationSnapshot?.().key, 'plugin:official.agent-opencode/opencode-run-json');
    stop();
    assert.throws(() => pinned.implementationSnapshot?.(), /session_implementation_unavailable/);
    assert.throws(() => service.forInvocation().implementationSnapshot?.(), /session_implementation_unavailable/);
    assert.notEqual(service.supportsToolExecutionPolicy?.(readOnly), true);
  });
}

test('implicit macOS and Linux roles use the native data home and retain the same binding restrictions', () => {
  const env = { HOME: '/fixture/profile', USERPROFILE: '/fixture/other-profile' };
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(usesDefaultOpenCodeRunJson(member, { HOME: env.HOME }, platform), true);
    assert.deepEqual(openCodeDataAuthority(env, platform), { root: env.HOME, parts: ['.local', 'share'] });
    assert.deepEqual(openCodeDataAuthority({ ...env, XDG_DATA_HOME: '/fixture/xdg' }, platform), {
      root: '/fixture/xdg',
      parts: [],
    });
    assert.deepEqual(
      openCodeDataAuthority(
        { ...env, XDG_DATA_HOME: '/fixture/xdg', CAT_CAFE_OPENCODE_DATA_HOME: '/fixture/bound' },
        platform,
      ),
      { root: '/fixture/bound', parts: [] },
    );
    assert.equal(openCodeDataAuthority({ ...env, CAT_CAFE_OPENCODE_DATA_HOME: 'relative' }, platform), undefined);
    assert.equal(openCodeDataAuthority({ USERPROFILE: env.USERPROFILE }, platform), undefined);
    assert.equal(openCodeDataAuthority({ ...env, OPENCODE_DB: 'other.db' }, platform), undefined);
    assert.equal(usesDefaultOpenCodeRunJson({ ...member, agentProvider: null }, env, platform), false);
    assert.equal(usesDefaultOpenCodeRunJson({ ...member, mcpSupport: true }, env, platform), false);
    assert.equal(usesDefaultOpenCodeRunJson(member, { ...env, OPENCODE_API_KEY: 'fixture-key' }, platform), false);
    assert.equal(
      usesDefaultOpenCodeRunJson(member, { ...env, OPENCODE_BASE_URL: 'https://example.invalid' }, platform),
      false,
    );
  }
  assert.deepEqual(openCodeDataAuthority(env, 'win32'), { root: env.USERPROFILE, parts: ['.local', 'share'] });
});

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
  assert.equal(resolveRuntimeMemberSessionRef({ ...member, agentProvider: null }), undefined);
  assert.equal(resolveRuntimeMemberSessionRef({ ...member, agentProvider: null }, acp), undefined);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...member, carrier: 'acp' }, acp), acp);
  assert.deepEqual(resolveRuntimeMemberSessionRef(member, acp), { pluginId: '!invalid', contributionId: '!invalid' });
  const unsupported = { ...member, mcpSupport: true };
  assert.deepEqual(resolveRuntimeMemberSessionRef(unsupported), archive);
  assert.equal(usesDefaultOpenCodeRunJson(unsupported), false);
});
