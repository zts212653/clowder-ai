import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { configStore } from '../../dist/config/ConfigStore.js';
import { InvocationServiceScope } from '../../dist/domains/cats/services/agents/invocation/invocation-service-scope.js';
import { prepareInvocationExecutionBinding } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { agentServiceGeneration } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

test('stale ACP admission rebuilds its source before the one configuration retry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'acp-admission-refresh-'));
  const catId = 'acp-refresh-kimi';
  const configs = catRegistry.getAllConfigs();
  const config = {
    ...configs.codex,
    id: catId,
    clientId: 'kimi',
    carrier: 'acp',
    provider: 'kimi',
    defaultModel: 'fixture-model',
    configurationSource: 'native_tool',
    accountRef: undefined,
    mcpSupport: false,
  };
  catRegistry.register(catId, config);
  const oldTimeout = process.env.CLI_TIMEOUT_MS;
  const timeout = oldTimeout === '12345' ? '12346' : '12345';
  const oldBaseUrl = process.env.KIMI_MODEL_BASE_URL;
  const baseUrl = 'https://after.example.invalid';
  process.env.KIMI_MODEL_BASE_URL = 'https://before.example.invalid';
  const scope = new InvocationServiceScope();
  t.after(async () => {
    await scope.dispose();
    configStore.reset();
    if (oldTimeout === undefined) delete process.env.CLI_TIMEOUT_MS;
    else process.env.CLI_TIMEOUT_MS = oldTimeout;
    if (oldBaseUrl === undefined) delete process.env.KIMI_MODEL_BASE_URL;
    else process.env.KIMI_MODEL_BASE_URL = oldBaseUrl;
    catRegistry.reset();
    Object.entries(configs).forEach(([id, value]) => catRegistry.register(id, value));
    rmSync(root, { recursive: true, force: true });
  });
  const input = {
    projectRoot: root,
    config,
    model: 'fixture-model',
    acpConfig: {
      command: process.execPath,
      startupArgs: [],
      transport: 'stdio',
      bootstrapRoot: join(root, 'bootstrap'),
    },
  };
  const create = () => configuredAcpMemberForAdmission(t, input);
  let current = create();
  const original = current;
  const pinned = scope.pin(current.service);
  const capture = (service) =>
    prepareInvocationExecutionBinding(
      { threadStore: null, apiUrl: 'http://127.0.0.1:13004' },
      { catId, threadId: 'fixture-thread', userId: 'owner', service, workingDirectory: root },
    );
  await capture(pinned);
  configStore.set('cli.timeoutMs', timeout);
  let refreshed = 0;
  const refresh = async () => {
    refreshed++;
    const previous = current;
    current = create();
    current.deferAcquireUntil(previous.retire());
  };
  const unchanged = await scope.admit(pinned, () => current.service, capture, undefined, refresh);
  assert.equal(refreshed, 0, 'an undeclared Host key must not rebuild the service');
  assert.equal(agentServiceGeneration(unchanged.service), agentServiceGeneration(pinned));
  assert.equal(current, original);
  assert.equal(original.matches(input), true, 'an unrelated change must keep the compatible member');

  process.env.KIMI_MODEL_BASE_URL = baseUrl;
  const admitted = await scope.admit(unchanged.service, () => current.service, capture, undefined, refresh);
  assert.equal(refreshed, 1, 'a fresh pin of the same stale factory cannot recover admission');
  assert.notEqual(agentServiceGeneration(admitted.service), agentServiceGeneration(pinned));
  assert.notEqual(current, original);
  assert.equal(original.matches(input), false);
  assert.equal(current.matches(input), true, 'fresh admission owns the independent launch source');
  assert.ok(admitted.executionBinding);
});
