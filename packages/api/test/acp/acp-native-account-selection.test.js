import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { writeCatalogAccount } from '../../dist/config/catalog-accounts.js';
import { prepareInvocationExecutionBinding } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { ExecutionAdmissionConflict } from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { isolateAccountAuthEnvironment } from '../helpers/account-auth-environment.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const source of ['native-whitespace', 'legacy-to-native']) {
  test(`configured ACP preserves effective ${source} account semantics`, async (t) => {
    t.after(isolateAccountAuthEnvironment());
    const root = mkdtempSync(join(tmpdir(), 'acp-native-selection-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const keys = ['CAT_CAFE_CONFIG_ROOT', 'CAT_CAFE_GLOBAL_CONFIG_ROOT', 'CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE'];
    const old = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.CAT_CAFE_CONFIG_ROOT = root;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    const all = catRegistry.getAllConfigs(),
      catId = 'acp-native-selection';
    const config = {
      ...all.codex,
      id: catId,
      clientId: 'anthropic',
      mcpSupport: false,
      defaultModel: 'fixture-model',
      configurationSource: source === 'native-whitespace' ? 'native_tool' : undefined,
      accountRef: source === 'native-whitespace' ? ' \t ' : undefined,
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
    writeCatalogAccount(root, 'claude', {
      clientId: 'anthropic',
      authType: 'oauth',
      envVars: { HOME: join(root, 'app-account-home') },
    });
    const build = (member) =>
      configuredAcpMemberForAdmission(t, {
        projectRoot: root,
        config: member,
        model: 'fixture-model',
      });
    let preparedHome;
    t.mock.method(AcpClient.prototype, 'initialize', async function () {
      preparedHome = this.config.preparedEnv.HOME;
      throw new Error('fixture stopped before OS launch');
    });
    const inspect = async (member) => {
      const events = await Array.fromAsync(member.service.invoke('fixture'));
      assert.match(events.find(({ type }) => type === 'error')?.error ?? '', /fixture stopped before OS launch/);
      return preparedHome;
    };
    const initial = build(config);
    const capture = (current) =>
      prepareInvocationExecutionBinding(
        { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
        { catId, service: current, userId: 'owner', threadId: 'thread' },
      );
    const original = await capture(initial.service);
    assert.equal(original.effectiveAccountRef, undefined);
    if (source === 'native-whitespace') {
      assert.equal(original.resolvedAccount, null);
      assert.notEqual(await inspect(initial), join(root, 'app-account-home'));
      return;
    }
    assert.equal(original.resolvedAccount.id, 'claude');
    assert.equal(await inspect(initial), join(root, 'app-account-home'));
    const members = catRegistry.getAllConfigs();
    catRegistry.reset();
    const native = { ...config, configurationSource: 'native_tool', accountRef: undefined };
    Object.entries(members).forEach(([id, member]) => catRegistry.register(id, id === catId ? native : member));
    await assert.rejects(capture(initial.service), ExecutionAdmissionConflict);
    await initial.retire();
    const replacement = build(native);
    assert.equal((await capture(replacement.service)).resolvedAccount, null);
    assert.notEqual(await inspect(replacement), join(root, 'app-account-home'));
  });
}
