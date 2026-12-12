import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { writeCatalogAccount } from '../../dist/config/catalog-accounts.js';
import { writeCredential } from '../../dist/config/credentials.js';
import { prepareInvocationExecutionBinding } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { ExecutionAdmissionConflict } from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { isolateAccountAuthEnvironment } from '../helpers/account-auth-environment.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const change of ['home', 'env', 'credential', 'quota', 'after-binding', 'account-selection', 'native-selection']) {
  test(`factory ACP account source handles a ${change} write at admission`, async (t) => {
    t.after(isolateAccountAuthEnvironment());
    const mode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    t.after(() => {
      if (mode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = mode;
    });
    const parent = resolve('artifacts/role-agent-refactor/acp-account-source');
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, 'fixture-'));
    const keys = ['CAT_CAFE_CONFIG_ROOT', 'CAT_CAFE_GLOBAL_CONFIG_ROOT'];
    const old = new Map(keys.map((key) => [key, process.env[key]]));
    keys.forEach((key) => {
      process.env[key] = root;
    });
    const all = catRegistry.getAllConfigs(),
      catId = 'acp-account-source';
    const config = {
      ...all.codex,
      id: catId,
      clientId: 'acp',
      defaultModel: 'fixture-model',
      configurationSource: 'managed_account',
      accountRef: 'owned-acp',
      mcpSupport: false,
    };
    catRegistry.register(catId, config);
    t.after(() => {
      old.forEach((value, key) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      catRegistry.reset();
      Object.entries(all).forEach(([id, member]) => catRegistry.register(id, member));
    });
    const account = {
      clientId: 'acp',
      authType: change === 'credential' ? 'api_key' : 'oauth',
      envVars: {
        HOME: join(root, 'before'),
        FIXTURE_ORDINARY: 'before',
        ...(change === 'credential' ? { FIXTURE_TOKEN: '${api_key}' } : {}),
      },
    };
    writeCatalogAccount(root, 'owned-acp', account);
    if (change === 'credential') writeCredential('owned-acp', { apiKey: 'fixture-before-only' }, root);
    const input = {
      projectRoot: root,
      config,
      model: 'fixture-model',
      acpConfig: { command: process.execPath, startupArgs: ['--fixture-acp'] },
    };
    const member = configuredAcpMemberForAdmission(t, input);
    const view = member.service;
    const mutate = () => {
      if (change === 'account-selection' || change === 'native-selection') {
        if (change === 'account-selection')
          writeCatalogAccount(root, 'other-owned-acp', { ...account, envVars: { HOME: join(root, 'after') } });
        const members = catRegistry.getAllConfigs();
        catRegistry.reset();
        Object.entries(members).forEach(([id, member]) =>
          catRegistry.register(
            id,
            id === catId
              ? {
                  ...member,
                  accountRef: change === 'account-selection' ? 'other-owned-acp' : undefined,
                  configurationSource: change === 'native-selection' ? 'native_tool' : 'managed_account',
                }
              : member,
          ),
        );
        return;
      }
      if (change === 'credential') writeCredential('owned-acp', { apiKey: 'fixture-after-only' }, root);
      else
        writeCatalogAccount(root, 'owned-acp', {
          ...account,
          ...(change === 'quota'
            ? { quota: { status: 'unsupported', source: 'codex_official_readonly', items: [], observedAt: Date.now() } }
            : {
                envVars: {
                  ...account.envVars,
                  ...(change === 'env' ? { FIXTURE_ORDINARY: 'after' } : { HOME: join(root, 'after') }),
                },
              }),
        });
    };
    let starts = 0;
    t.mock.method(AcpClient.prototype, 'initialize', async function () {
      starts++;
      assert.equal(this.config.preparedEnv.HOME, join(root, 'before'));
      if (change === 'credential') assert.equal(this.config.preparedEnv.FIXTURE_TOKEN, 'fixture-after-only');
      return {};
    });
    t.mock.method(AcpClient.prototype, 'newSession', async () => ({ sessionId: 'owned-account-session' }));
    t.mock.method(AcpClient.prototype, 'hasPromptFinalResponse', () => true);
    t.mock.method(AcpClient.prototype, 'promptStream', async function* () {
      yield {
        sessionId: 'owned-account-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'owned-account-reply' } },
      };
      return 'end_turn';
    });
    if (change !== 'after-binding') mutate();
    const pending = prepareInvocationExecutionBinding(
      { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
      { catId, service: view, threadId: 'thread', userId: 'owner' },
    );
    if (!['quota', 'after-binding'].includes(change)) {
      await assert.rejects(
        pending,
        (error) => error instanceof ExecutionAdmissionConflict && !/fixture-(before|after)-only/.test(error.message),
      );
      assert.equal(member.getMetrics().coldStartCount, 0);
      await member.retire();
      const replacement = configuredAcpMemberForAdmission(t, {
        ...input,
        config: catRegistry.tryGet(catId).config,
      });
      const next = await prepareInvocationExecutionBinding(
        { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
        { catId, service: replacement.service, threadId: 'thread', userId: 'owner' },
      );
      if (change === 'native-selection') {
        assert.equal(next.resolvedAccount, null);
        return;
      }
      if (change !== 'account-selection')
        assert.equal(next.accountEnv.FIXTURE_ORDINARY, change === 'env' ? 'after' : 'before');
      if (change === 'account-selection') assert.equal(next.effectiveAccountRef, 'other-owned-acp');
      if (change === 'home') assert.equal(next.accountEnv.HOME, join(root, 'after'));
      if (change === 'credential') {
        assert.equal(next.accountEnv.FIXTURE_TOKEN, undefined, 'credentials stay within the process launch');
        const output = await Array.fromAsync(
          replacement.service.invoke('credential fixture', {
            ...next.providerOptions,
            executionPreferences: next.executionPreferences,
          }),
        );
        assert.ok(
          output.some((m) => m.type === 'text' && m.content === 'owned-account-reply'),
          JSON.stringify(output),
        );
        assert.equal(starts, 1);
      }
      return;
    }
    const binding = await pending;
    assert.equal(binding.accountEnv.HOME, join(root, 'before'));
    if (change === 'after-binding') mutate();
    const messages = await Array.fromAsync(
      view.invoke('owned task', {
        ...binding.providerOptions,
        executionPreferences: binding.executionPreferences,
      }),
    );
    assert.deepEqual(
      messages.filter((m) => m.type === 'error'),
      [],
    );
    assert.ok(messages.some((m) => m.type === 'text' && m.content === 'owned-account-reply'));
    assert.equal(starts, 1);
  });
}
