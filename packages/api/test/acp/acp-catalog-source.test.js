import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { getAcpConfig } from '../../dist/config/cat-config-loader.js';
import { prepareInvocationExecutionBinding } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ExecutionAdmissionConflict } from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { isolateAccountAuthEnvironment } from '../helpers/account-auth-environment.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const change of ['startup-args', 'removed', 'damaged', 'unchanged', 'after-freeze']) {
  test(`catalog ACP launch source handles ${change} without mixing a new binding with an old pool`, async (t) => {
    t.after(isolateAccountAuthEnvironment());
    const parent = resolve('artifacts/role-agent-refactor/acp-catalog-source');
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, 'fixture-'));
    const previous = process.env.CAT_CAFE_CONFIG_ROOT;
    process.env.CAT_CAFE_CONFIG_ROOT = root;
    const all = catRegistry.getAllConfigs(),
      catId = 'acp-catalog-source';
    const config = {
      ...all.codex,
      id: catId,
      clientId: 'acp',
      carrier: 'acp',
      configurationSource: 'native_tool',
      accountRef: undefined,
      mcpSupport: false,
      defaultModel: '',
    };
    catRegistry.register(catId, config);
    t.after(() => {
      if (previous === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = previous;
      catRegistry.reset();
      Object.entries(all).forEach(([id, member]) => catRegistry.register(id, member));
    });
    const templatePath = join(root, 'cat-template.json');
    const before = { command: process.execPath, startupArgs: ['--before'], mcpWhitelist: [] };
    const write = (acp) =>
      writeFileSync(
        templatePath,
        JSON.stringify({ breeds: [{ id: 'fixture', variants: [{ id: 'default', catId, acp }] }] }),
      );
    write(before);
    assert.deepEqual(getAcpConfig(catId, root), before, 'the test must read the real catalog/template owner');
    const read = () => getAcpConfig(catId, root);
    const input = (acpConfig = read()) => ({
      projectRoot: root,
      config,
      model: '',
      acpConfig: { ...acpConfig, bootstrapRoot: join(root, 'bootstrap') },
      readCurrentAcpConfig: () => {
        const latest = read();
        return latest && { ...latest, bootstrapRoot: join(root, 'bootstrap') };
      },
    });
    const build = () => configuredAcpMemberForAdmission(t, input());
    const member = build();
    const capture = (current) =>
      prepareInvocationExecutionBinding(
        { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
        { catId, service: current, threadId: 'thread', userId: 'owner' },
      );
    const mutate = () => {
      if (change === 'damaged') writeFileSync(templatePath, '{');
      else if (change === 'removed') write(null);
      else write({ ...before, startupArgs: ['--after'] });
    };
    if (!['unchanged', 'after-freeze'].includes(change)) {
      mutate();
      await assert.rejects(capture(member.service), ExecutionAdmissionConflict);
      assert.equal(member.getMetrics().coldStartCount, 0);
      if (change === 'startup-args') {
        await member.retire();
        const next = build();
        await capture(next.service);
        assert.equal(next.matches(input({ ...before, startupArgs: ['--after'] })), true);
        assert.equal(next.matches(input(before)), false);
      } else assert.equal(getAcpConfig(catId, root), undefined);
      return;
    }
    const binding = await capture(member.service);
    if (change === 'after-freeze') mutate();
    assert.deepEqual(binding.providerOptions.frozenAcpMcpServers, []);
    assert.equal(member.matches(input(before)), change !== 'after-freeze');
    assert.equal(member.getMetrics().coldStartCount, 0);
  });
}
