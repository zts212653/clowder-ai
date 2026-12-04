import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { KimiAgentService } from '../../dist/domains/cats/services/agents/providers/KimiAgentService.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { readSessionContractSettings } from '../../dist/domains/cats/services/agents/session-contract/session-contract-settings.js';
import { collect, FakeSessionProvider, options } from './fake-session-provider.js';

const bindings = JSON.stringify({ other: 'plugin:local.agent-session-reference/agent' });
for (const mode of [undefined, '', 'plugin'])
  for (const [branch, create] of [
    ['acp', () => new AcpAgentService({ catId: 'codex', pool: {}, poolKey: {}, projectRoot: '/tmp' })],
    ['client', () => new KimiAgentService({ catId: 'codex', model: 'test', rawArchive: {} })],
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

test('syncAgentRegistry checks the startup policy before selecting either service path', async () => {
  const source = await readFile(new URL('../../src/index.ts', import.meta.url), 'utf8');
  assert.match(
    source,
    /const sessionRef = resolveRuntimeMemberSessionRef[\s\S]*?sessionContractSettings.bindings.get\(id\)/,
  );
  assert.equal(
    source.match(/const requireFirstPartyAgentPlugins\s*=\s*([^;]+);/)?.[1],
    "process.platform === 'win32'",
    'Windows runtime needs no launcher override',
  );
  assert.match(
    source,
    /windowsPluginAgentBindingFailure\(\s*requireFirstPartyAgentPlugins,\s*config,\s*acpConfig,\s*sessionRef[\s\S]*?agentRegistry.markUnavailable\(id, unavailable\);[\s\S]*?const service = await selectSessionAgentService/,
  );
  assert.ok(source.indexOf('selectSessionAgentService<') < source.indexOf('let acpService:'));
  assert.match(source, /if \(service\) agentRegistry.register\(id, service\)/);
});

test('ordinary Kimi uses its official adapter while explicit provider choices retain priority', async () => {
  const { resolveRuntimeMemberSessionRef } = await import(
    '../../dist/domains/cats/services/agents/session-contract/plugin-agent-provider.js'
  );
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const role = Object.freeze({ id: 'old-kimi', clientId: 'kimi', carrier: 'cli', accountRef: 'saved-profile' });
  assert.deepEqual(resolveRuntimeMemberSessionRef(role), ref);
  assert.deepEqual(resolveRuntimeMemberSessionRef({ ...role, agentProvider: 'plugin:alternate.worker/kimi' }), {
    pluginId: 'alternate.worker',
    contributionId: 'kimi',
  });
  assert.equal(resolveRuntimeMemberSessionRef({ ...role, carrier: 'acp' }), undefined);
  assert.equal(role.accountRef, 'saved-profile');
  const registry = new SessionImplementationRegistry();
  const service = selectSessionAgentService(
    resolveRuntimeMemberSessionRef(role),
    (selected) => new RegisteredSessionAgentService({ catId: role.id, registry, ref: selected }),
    () => assert.fail('A missing official adapter must leave the native Kimi role unavailable'),
  );
  const errors = await collect(service.invoke('x', options({ hostSessionId: 'missing-plugin' })));
  assert.equal(errors[0].errorCode, 'session_implementation_unavailable');
});

test('the registered Kimi carrier preserves scoped account admission on its invocation view', async () => {
  const { kimiNativeMemberPreparation } = await import(
    '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js'
  );
  const service = new RegisteredSessionAgentService({
    catId: 'kimi',
    ref: { pluginId: 'official.agent-kimi', contributionId: 'kimi' },
    registry: new SessionImplementationRegistry(),
    ...kimiNativeMemberPreparation('kimi'),
  });
  for (const carrier of [service, service.forInvocation()]) {
    const account = { accountRef: 'fixture', accountRevision: 'fixture', displayName: 'Test account' };
    assert.throws(() => carrier.assertScopedMemberAccount(undefined), /kimi_scoped_account_required/);
    assert.throws(
      () => carrier.assertScopedMemberAccount({ ...account, authType: 'oauth' }),
      /kimi_scoped_oauth_unavailable/,
    );
    assert.doesNotThrow(() => carrier.assertScopedMemberAccount({ ...account, authType: 'api_key' }));
  }
});
