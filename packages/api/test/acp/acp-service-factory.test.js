import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { defaultAcpPoolMaxProcesses } from '@cat-cafe/shared';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

for (const { clientId, maximum, expected } of [
  { clientId: 'acp', expected: 20 },
  { clientId: 'opencode', expected: 20 },
  { clientId: 'google', expected: 3 },
  { clientId: 'acp', maximum: 10, expected: 10 },
  { clientId: 'google', maximum: 8, expected: 8 },
]) {
  test('configured ACP capacity for ' + clientId + ' uses ' + (maximum ?? 'its registered default'), async (t) => {
    const signal = t.signal;
    const leases = createAcpStdioLeases({
      lifetime: signal,
      idleTtlMs: 60_000,
      maxProcesses: maximum ?? defaultAcpPoolMaxProcesses(clientId),
      multiplex: false,
      createClient: () => ({
        isAlive: true,
        isCwdIntact: true,
        async initialize() {},
        async close() {},
        isSessionSafeForReuse: () => true,
      }),
    });
    t.after(() => leases.stop());
    const acquired = await Promise.all(Array.from({ length: expected }, () => leases.acquire(undefined, signal)));
    assert.equal(leases.getMetrics().liveProcessCount, expected);
    await assert.rejects(leases.acquire(undefined, signal), /at capacity/);
    await Promise.all(acquired.map((lease) => lease.release()));
  });
}

function isolatedProject(t, prefix) {
  const projectRoot = mkdtempSync(join(tmpdir(), prefix));
  const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  t.after(() => {
    if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
    rmSync(projectRoot, { recursive: true, force: true });
  });
  return projectRoot;
}
const memberInput = (projectRoot) => ({
  projectRoot,
  model: 'configured-model',
  config: {
    id: 'configured-acp-fixture',
    clientId: 'acp',
    configurationSource: 'native_tool',
    defaultModel: 'legacy-model',
    mcpSupport: false,
  },
  acpConfig: { startupArgs: ['--model', '$' + '{model}'] },
});

test('configured ACP bootstrap and public context agree on the effective model', async (t) => {
  const projectRoot = isolatedProject(t, 'acp-effective-model-');
  const input = memberInput(projectRoot);
  const member = configuredAcpMemberForAdmission(t, input);
  let config;
  t.mock.method(AcpClient.prototype, 'initialize', async function () {
    config = this.config;
    throw new Error('fixture stopped before OS launch');
  });
  assert.match(
    (await Array.fromAsync(member.service.invoke('fixture', { workingDirectory: projectRoot }))).find(
      ({ type }) => type === 'error',
    )?.error ?? '',
    /fixture stopped before OS launch/,
  );
  assert.deepEqual(config.args, ['--model', 'configured-model']);
  assert.deepEqual(member.service.contextBinding(), { model: 'configured-model', source: 'service_spawn' });
  const current = {
    ...input,
    acpConfig: { ...input.acpConfig, command: process.execPath, bootstrapRoot: join(projectRoot, 'bootstrap') },
  };
  assert.equal(member.matches(current), true);
  assert.equal(member.matches({ ...current, config: { ...input.config, contextWindow: 128_000 } }), false);
});

test('configured ACP resolves project-relative launch files inside its isolated bootstrap path', async (t) => {
  const projectRoot = isolatedProject(t, 'acp-cold-bootstrap-');
  writeFileSync(join(projectRoot, 'agent.js'), '// fixture');
  writeFileSync(join(projectRoot, 'agent.json'), '{}');
  const input = memberInput(projectRoot);
  const bootstrap = join(projectRoot, 'bootstrap');
  const member = configuredAcpMemberForAdmission(t, {
    ...input,
    acpConfig: { command: './agent.js', startupArgs: ['--config=./agent.json'], bootstrapRoot: bootstrap },
  });
  const plans = [];
  t.mock.method(AcpClient.prototype, 'initialize', async function () {
    plans.push(this.config);
    throw new Error('fixture stopped before OS launch');
  });
  assert.match(
    (await Array.fromAsync(member.service.invoke('fixture', { workingDirectory: projectRoot }))).find(
      ({ type }) => type === 'error',
    )?.error ?? '',
    /fixture stopped before OS launch/,
  );
  const [first] = plans;
  assert.equal(first.command, join(projectRoot, 'agent.js'));
  assert.deepEqual(first.args, ['--config=' + join(projectRoot, 'agent.json')]);
  const child = relative(bootstrap, first.cwd);
  assert.ok(child && !child.startsWith('..') && !isAbsolute(child));
  rmSync(first.cwd, { recursive: true });
  assert.match(
    (await Array.fromAsync(member.service.invoke('fixture', { workingDirectory: projectRoot }))).find(
      ({ type }) => type === 'error',
    )?.error ?? '',
    /fixture stopped before OS launch/,
  );
  assert.equal(plans[1].cwd, first.cwd);
  assert.ok(existsSync(first.cwd));
});
