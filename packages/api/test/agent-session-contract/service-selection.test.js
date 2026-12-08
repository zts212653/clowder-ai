import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { readSessionContractSettings } from '../../dist/domains/cats/services/agents/session-contract/session-contract-settings.js';
import { collect, FakeSessionProvider, options } from './fake-session-provider.js';

class GenericCliFixture {
  async *invoke() {
    yield { type: 'done' };
  }
}

const bindings = JSON.stringify({ other: 'plugin:local.agent-session-reference/agent' });
for (const mode of [undefined, '', 'plugin'])
  for (const [branch, create] of [
    [
      'acp',
      () =>
        scriptedAcpMember({
          projectRoot: '/tmp',
          config: { id: 'codex', clientId: 'acp', defaultModel: '', mcpSupport: false },
        }),
    ],
    ['client', () => new GenericCliFixture()],
  ])
    test(`unbound ${branch} cat in ${mode ?? 'default'} uses the off service class/branch without bridge logs`, async (t) => {
      const logs = [];
      const calls = [];
      const registry = new SessionImplementationRegistry();
      const provider = new FakeSessionProvider();
      registry.register({ pluginId: 'local.agent-session-reference', contributionId: 'agent' }, () => provider);
      const select = (value) => {
        const settings = readSessionContractSettings({
          CAT_CAFE_AGENT_SESSION_CONTRACT: value,
          CAT_CAFE_AGENT_SESSION_BINDINGS: bindings,
        });
        return selectSessionAgentService(
          settings.bindings.get('codex'),
          (ref) => {
            calls.push('registered');
            return new RegisteredSessionAgentService({
              catId: 'codex',
              registry,
              ref,
              log: { info: (...a) => logs.push(a), warn() {} },
            });
          },
          () => {
            calls.push(branch);
            const service = create();
            t.mock.method(service, 'invoke', async function* () {
              yield { type: 'done' };
            });
            return service;
          },
        );
      };
      const off = select('off');
      const enabled = select(mode);
      assert.equal(enabled.constructor, off.constructor);
      assert.deepEqual(calls, [branch, branch]);
      await collect(enabled.invoke('x', options({ hostSessionId: 'host' })));
      assert.equal(
        logs.some((args) => args.includes('[session-contract] bridged')),
        false,
      );
      assert.equal(provider.calls.open.length, 0);
    });

test('bound cat chooses Registered service and logs bridging; off ignores the same binding', async () => {
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'local.agent-session-reference', contributionId: 'agent' };
  registry.register(ref, () => new FakeSessionProvider());
  const logs = [];
  for (const mode of [undefined, 'plugin', 'off']) {
    const settings = readSessionContractSettings({
      CAT_CAFE_AGENT_SESSION_CONTRACT: mode,
      CAT_CAFE_AGENT_SESSION_BINDINGS: JSON.stringify({ codex: 'plugin:local.agent-session-reference/agent' }),
    });
    const service = selectSessionAgentService(
      settings.bindings.get('codex'),
      (selected) =>
        new RegisteredSessionAgentService({
          catId: 'codex',
          ref: selected,
          registry,
          log: { info: (...a) => logs.push(a), warn() {} },
        }),
      () => undefined,
    );
    if (mode === 'off') assert.equal(service, undefined);
    else {
      assert.ok(service instanceof RegisteredSessionAgentService);
      await collect(service.invoke('x', options({ hostSessionId: 'host' })));
      await service.releaseAll('test');
    }
  }
  assert.equal(logs.filter((args) => args.includes('[session-contract] bridged')).length, 2);
});

test('syncAgentRegistry checks startup policy before selecting a registered or generic ACP service', async () => {
  const source = await readFile(new URL('../../src/index.ts', import.meta.url), 'utf8');
  const binding = source.indexOf('const sessionRef = resolveRuntimeMemberSessionRef(');
  const guard = source.indexOf('windowsPluginAgentBindingFailure(', binding);
  const select = source.indexOf('const service = await selectSessionAgentService<', guard);
  const acp = source.indexOf('createConfiguredAcpMember(next)', select);
  assert.ok(binding >= 0 && binding < guard && guard < select && select < acp);
  assert.match(
    source.slice(binding, guard),
    /sessionContractSettings\.bindings\.get\(id\),\s*acpConfig\?\.agentProvider/,
  );
  assert.match(
    source.slice(guard, select),
    /windowsPluginAgentBindingFailure\(\s*true,\s*config,\s*acpConfig,\s*sessionRef\s*\);[\s\S]*?agentRegistry\.markUnavailable\(id, unavailable\);\s*return;/,
  );
  assert.match(source.slice(select, acp), /if \(config\.carrier !== 'acp'\)[\s\S]*?AGENT_PLUGIN_BINDING_REQUIRED/);
  assert.match(source.slice(acp), /if \(service\) agentRegistry\.register\(id, service\)/);
});

test('native Kimi members select the official adapter without changing their saved identity', async () => {
  const { resolveRuntimeMemberSessionRef } = await import(
    '../../dist/domains/plugin/declared/agent-adapter-official-clients.js'
  );
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const cat = Object.freeze({ id: 'old-kimi', clientId: 'kimi', carrier: 'cli', accountRef: 'known-profile' });
  assert.deepEqual(resolveRuntimeMemberSessionRef(cat), ref);
  assert.equal(resolveRuntimeMemberSessionRef({ ...cat, agentProvider: null }), undefined);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...cat, agentProvider: 'plugin:alternative.worker/kimi' }), {
    pluginId: 'alternative.worker',
    contributionId: 'kimi',
  });
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...cat, carrier: 'acp' }), ref);
  assert.equal(resolveRuntimeMemberSessionRef({ ...cat, clientId: 'claude' }), undefined);
  assert.equal(cat.accountRef, 'known-profile');
  const registry = new SessionImplementationRegistry();
  const service = selectSessionAgentService(
    resolveRuntimeMemberSessionRef(cat),
    (selected) => new RegisteredSessionAgentService({ catId: cat.id, registry, ref: selected }),
    () => assert.fail('Host legacy Kimi execution must not run'),
  );
  const errors = await collect(service.invoke('x', options({ hostSessionId: 'missing-plugin' })));
  assert.equal(errors[0].errorCode, 'session_implementation_unavailable');
  assert.match(errors[0].error, /official\.agent-kimi/);
});

test('the registered Kimi carrier preserves scoped member account admission', async () => {
  const { kimiNativeMemberPreparation } = await import(
    '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js'
  );
  const service = new RegisteredSessionAgentService({
    catId: 'kimi',
    ref: { pluginId: 'official.agent-kimi', contributionId: 'kimi' },
    registry: new SessionImplementationRegistry(),
    ...kimiNativeMemberPreparation('kimi'),
  });
  for (const candidate of [service, service.forInvocation()]) {
    const snapshot = { accountRef: 'selected', accountRevision: 'fixture', displayName: 'QA' };
    assert.throws(() => candidate.assertScopedMemberAccount(undefined), /kimi_scoped_account_required/);
    assert.throws(
      () => candidate.assertScopedMemberAccount({ ...snapshot, authType: 'oauth' }),
      /kimi_scoped_oauth_unavailable/,
    );
    assert.doesNotThrow(() => candidate.assertScopedMemberAccount({ ...snapshot, authType: 'api_key' }));
  }
});

test('Host options are opt-in on the bridge, including nonserializable Host ports', async () => {
  const { AgentSessionBridgeService } = await import(
    '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js'
  );
  for (const passHostOptions of [false, true]) {
    const provider = new FakeSessionProvider();
    const opts = options({ runtimeInteractionPort: { invoke() {} } });
    const bridge = new AgentSessionBridgeService({
      catId: 'codex',
      provider,
      passHostOptions,
      resolveHostSession: () => ({ sessionId: 'host' }),
    });
    await collect(bridge.invoke('x', opts));
    assert.equal(provider.calls.start[0].input.hostOptions, passHostOptions ? opts : undefined);
    assert.equal(Object.hasOwn(provider.calls.start[0].input, 'hostOptions'), passHostOptions);
  }
});

test('bridge marker uses Pino structured fields and does not log Host credentials', async () => {
  const ref = { pluginId: 'local.agent-session-reference', contributionId: 'agent' };
  const { default: pino } = await import('pino');
  const lines = [];
  const log = pino(
    {},
    {
      write(line) {
        lines.push(JSON.parse(line));
      },
    },
  );
  const registry = new SessionImplementationRegistry();
  registry.register(ref, () => new FakeSessionProvider());
  const service = new RegisteredSessionAgentService({ catId: 'codex', ref, registry, log });
  await collect(service.invoke('x', options({ hostSessionId: 'host', callbackEnv: { token: 'not-for-logs' } })));
  assert.deepEqual(
    lines.filter((line) => line.msg === '[session-contract] bridged').map((line) => line.catId),
    ['codex'],
  );
  assert.equal(JSON.stringify(lines).includes('not-for-logs'), false);
  await service.releaseAll('test');
});

test('reference package has no executable runtime and keeps native launch outside the archive', async () => {
  const dir = new URL('../fixtures/agent-session-reference/plugin/', import.meta.url);
  assert.deepEqual((await readdir(dir)).sort(), ['agent-provider.json', 'manifest.json']);
  assert.equal(JSON.parse(await readFile(new URL('manifest.json', dir), 'utf8')).runtime, undefined);
  const declaration = JSON.parse(await readFile(new URL('agent-provider.json', dir), 'utf8'));
  assert.deepEqual(declaration.acp.startupArgs, ['/HOST_GENERATED/fake-acp-agent.mjs']);
  const invocation = await readFile(
    new URL('../../src/domains/cats/services/agents/invocation/invoke-single-cat.ts', import.meta.url),
    'utf8',
  );
  assert.match(invocation, /hostSessionId: activeSessionRecordForResume\?\.id/);
});
