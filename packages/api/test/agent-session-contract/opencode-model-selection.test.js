import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  applySessionConfiguration,
  resolveSessionOption,
} from '../../dist/domains/cats/services/agents/providers/acp/session-configuration.js';

// OpenCode 1.19.0 session/new receipt captured in the isolated 1c environment.
const receipt = JSON.parse(
  await readFile(new URL('../fixtures/opencode-session-config.json', import.meta.url), 'utf8'),
);
const model = 'opencode/deepseek-v4.1-flash-free';
for (const requested of [model, 'deepseek-v4.1-flash-free']) {
  test(`OpenCode native select options resolve ${requested} to the advertised wire value`, async () => {
    const session = { sessionId: 'opencode-session', ...structuredClone(receipt) };
    assert.deepEqual(resolveSessionOption(session, 'model', requested), {
      configId: 'model',
      value: model,
      unchanged: false,
    });
    const requests = [];
    await applySessionConfiguration(
      {
        async setSessionConfigOption(sessionId, configId, value) {
          requests.push({ sessionId, configId, value });
          const updated = structuredClone(receipt);
          updated.configOptions[0].currentValue = value;
          return updated;
        },
      },
      session,
      { model: requested },
    );
    assert.deepEqual(requests, [{ sessionId: 'opencode-session', configId: 'model', value: model }]);
  });
}

test('signed ACP rejects a missing selected API model before opening a native process', async (t) => {
  const pluginId = 'official.agent-opencode';
  const ref = { pluginId, contributionId: 'opencode' };
  const nativeId = 'ses_nativefixture123';
  const captured = [];
  const key = Symbol.for('fixture.selected-acp-model');
  globalThis[key] = captured;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (
        !context.parentURL?.endsWith('/agent-launch-transport.js') ||
        !resolved.url.endsWith('/agent-launch-gatekeeper.js')
      )
        return resolved;
      const url = JSON.stringify(resolved.url);
      const source = `
        import * as actual from ${url};
        export * from ${url};
        export function createAgentLaunchProcess(scope) {
          if (!scope.invocationId?.startsWith('fixture-acp-model-')) return actual.createAgentLaunchProcess(scope);
          globalThis[Symbol.for('fixture.selected-acp-model')].push({
            action: scope.action, model: scope.model, useKey: Boolean(scope.accountSlots?.apiKey),
          });
          return async () => { throw new Error('native process stopped by fixture'); };
        }`;
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    },
  });
  const previousRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  t.after(() => {
    hooks.deregister();
    delete globalThis[key];
    if (previousRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = previousRoot;
  });
  const { catRegistry } = await import('@cat-cafe/shared');
  const { writeCatalogAccount } = await import('../../dist/config/catalog-accounts.js');
  const { writeCredential } = await import('../../dist/config/credentials.js');
  const { freezeExecutionAccountBinding } = await import(
    '../../dist/domains/cats/services/agents/invocation/execution-account-binding.js'
  );
  const { RegisteredSessionAgentService } = await import(
    '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js'
  );
  const { setupBundledOfficialAgentRuntime } = await import('../helpers/bundled-official-agent-runtime.js');
  const bundled = await setupBundledOfficialAgentRuntime(t, [pluginId]);
  const projectRoot = await realpath(bundled.projectRoot);
  process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
  const accountRef = 'fixture-selected-opencode';
  writeCatalogAccount(projectRoot, accountRef, {
    clientId: 'opencode',
    authType: 'api_key',
    baseUrl: 'http://127.0.0.1:1/v1',
    models: [model],
  });
  writeCredential(accountRef, { apiKey: 'fixture-never-sent-opencode-key' }, projectRoot);

  for (const [name, selectedModel, useKey, resume] of [
    ['fresh-empty', '', true, undefined],
    ['saved-whitespace', '   ', true, nativeId],
    ['active-explicit', model, true, undefined],
    ['native-default', '', false, undefined],
  ]) {
    const catId = 'fixture-acp-model-' + name;
    const config = {
      id: catId,
      displayName: 'Fixture OpenCode',
      clientId: 'opencode',
      carrier: 'acp',
      agentProvider: 'plugin:official.agent-opencode/opencode',
      defaultModel: selectedModel,
      mcpSupport: false,
      ...(useKey
        ? { configurationSource: 'managed_account', accountBindingMode: 'override', accountRef }
        : { configurationSource: 'native_tool' }),
    };
    catRegistry.register(catId, config);
    const frozen = freezeExecutionAccountBinding({
      catId,
      catConfig: config,
      workspace: { workingDirectory: projectRoot, usesDefaultWorkspace: true },
    });
    const service = new RegisteredSessionAgentService({
      catId,
      ref,
      registry: bundled.registry,
      resolveInstructions: async () => 'Isolated input.',
    });
    await service.prepare();
    const events = await Array.fromAsync(
      service.invoke('The fixture never sends this input.', {
        invocationId: catId,
        hostSessionId: catId,
        workingDirectory: projectRoot,
        executionAccountProjectRoot: projectRoot,
        executionAccount: frozen.executionAccount,
        accountEnv: frozen.accountEnv,
        executionPreferences: frozen.executionPreferences,
        ...(resume && { sessionId: resume, requireExactResume: true }),
        signal: t.signal,
        beforeProviderLaunch: async () => assert.fail('native input was sent'),
      }),
    );
    await service.releaseAll('fixture finished');
    const launches = captured.splice(0);
    if (useKey && !selectedModel.trim()) {
      assert.deepEqual(launches, []);
      assert.ok(events.some(({ type, error }) => type === 'error' && error.includes('explicit frozen model')));
    } else {
      assert.deepEqual(launches, [
        { action: 'openSession', model: selectedModel, useKey },
        { action: 'startTurn', model: selectedModel, useKey },
      ]);
    }
  }
});

test('OpenCode short model ids reject ambiguity; an exact advertised value still wins', () => {
  const session = structuredClone(receipt);
  session.configOptions[0].options.push({ value: 'other/deepseek-v4.1-flash-free', name: 'Other model' });
  assert.throws(() => resolveSessionOption(session, 'model', 'deepseek-v4.1-flash-free'), /不唯一/);
  assert.equal(resolveSessionOption(session, 'model', model).value, model);
  assert.throws(() => resolveSessionOption(session, 'model', 'missing-model'), /无效/);
});

test('OpenCode selection already at the advertised model sends no redundant config request', async () => {
  const session = { sessionId: 'opencode-session', ...structuredClone(receipt) };
  session.configOptions[0].currentValue = model;
  await applySessionConfiguration({ setSessionConfigOption: () => assert.fail('already selected') }, session, {
    model: 'deepseek-v4.1-flash-free',
  });
});

for (const requested of [model, 'deepseek-v4.1-flash-free']) {
  test(`native ACP invocation replays OpenCode configOptions and prompts with selected model: ${requested}`, async () => {
    const { catRegistry } = await import('@cat-cafe/shared');
    const { scriptedAcpMember } = await import('../helpers/configured-acp-member.js');
    const catId = requested === model ? 'opencode-model-full' : 'opencode-model-short';
    catRegistry.register(catId, {
      id: catId,
      clientId: 'acp',
      configurationSource: 'native_tool',
      defaultModel: requested,
      mcpSupport: false,
    });
    let current;
    const selected = [];
    let prompted = false;
    const client = {
      async newSession() {
        current = { sessionId: 'opencode-session', ...structuredClone(receipt) };
        return current;
      },
      async setSessionConfigOption(_id, configId, value) {
        assert.equal(configId, 'model');
        assert.equal(value, model);
        selected.push(value);
        current = structuredClone(current);
        current.configOptions[0].currentValue = value;
        return { configOptions: current.configOptions };
      },
      async *promptStream() {
        prompted = true;
        assert.equal(current.configOptions[0].currentValue, model);
        yield {
          sessionId: 'opencode-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的。' } },
        };
        return 'end_turn';
      },
      onCapacity() {},
      offCapacity() {},
      clearRecentCapacitySignal() {},
    };
    const service = scriptedAcpMember({
      config: catRegistry.getAllConfigs()[catId],
      client,
      projectRoot: '/tmp',
    });
    const messages = [];
    for await (const message of service.invoke('只回复好的。')) messages.push(message);
    assert.equal(prompted, true);
    assert.ok(selected.length > 0);
    assert.equal(
      messages.some((message) => message.type === 'error'),
      false,
    );
    assert.equal(messages.find((message) => message.type === 'text')?.metadata.model, model);
    assert.equal(messages.filter((message) => message.type === 'done').length, 1);
  });
}
