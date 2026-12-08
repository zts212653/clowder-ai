import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { ExecutionAdmissionConflict } from '../../dist/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { invalidateCliCommand } from '../../dist/utils/cli-resolve.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

async function fixture(t, keys = [], label = 'ACP launch validation ') {
  const projectRoot = await mkdtemp(join(tmpdir(), label));
  const names = [...keys, 'CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE'];
  const previous = new Map(names.map((key) => [key, process.env[key]]));
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  t.after(async () => {
    previous.forEach((value, key) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = {
    id: 'fixture-acp',
    clientId: 'acp',
    configurationSource: 'native_tool',
    defaultModel: '',
    mcpSupport: false,
  };
  const create = (acpConfig, override = {}) =>
    configuredAcpMemberForAdmission(t, {
      projectRoot,
      config: { ...config, ...override },
      model: '',
      acpConfig,
    });
  let observed;
  t.mock.method(AcpClient.prototype, 'initialize', async function () {
    observed = this.config;
    throw new Error('fixture stopped before OS launch');
  });
  const inspect = async (member, admitted) => {
    observed = undefined;
    const events = await Array.fromAsync(member.service.invoke('fixture', admitted));
    assert.match(events.find(({ type }) => type === 'error')?.error ?? '', /fixture stopped before OS launch/);
    assert.ok(observed);
    return observed;
  };
  return { projectRoot, create, inspect, previous };
}

test('cold ACP starts keep the admitted command selection after PATH changes', async (t) => {
  const f = await fixture(t, ['PATH']);
  const a = join(f.projectRoot, 'client A');
  const b = join(f.projectRoot, 'client B');
  await Promise.all([mkdir(a), mkdir(b)]);
  const command = 'fixture-' + randomUUID();
  const leaf = command + (process.platform === 'win32' ? '.exe' : '');
  await Promise.all([a, b].map((dir) => writeFile(join(dir, leaf), '#!/bin/sh\nexit 0\n', { mode: 0o700 })));
  const acp = { command, startupArgs: [] };
  process.env.PATH = a + delimiter + (f.previous.get('PATH') ?? '');
  const old = f.create(acp);
  const admitted = await old.service.captureInvocationOptions({});
  process.env.PATH = b + delimiter + (f.previous.get('PATH') ?? '');
  invalidateCliCommand(command);
  assert.equal((await f.inspect(old, admitted)).preparedSpawn.command.toLowerCase(), join(a, leaf).toLowerCase());
  const current = f.create(acp);
  assert.equal((await f.inspect(current)).preparedSpawn.command.toLowerCase(), join(b, leaf).toLowerCase());
});

test(
  'Windows ACP audits the current shim entry and keeps admitted Unicode and shell metacharacters literal',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const f = await fixture(t, ['NODE_OPTIONS', 'NODE_PATH'], '猫猫 shim ');
    process.env.NODE_OPTIONS = '';
    process.env.NODE_PATH = '';
    const shim = join(f.projectRoot, 'client.cmd');
    const a = join(f.projectRoot, 'entry-a.js');
    const b = join(f.projectRoot, 'entry-b.js');
    await Promise.all([a, b].map((file) => writeFile(file, '// synthetic, never executed\n')));
    await writeFile(shim, '@"%dp0%\\entry-a.js" %*\n');
    const literal = '保留 spaces & "quoted" ^ | tail';
    const acp = { command: shim, startupArgs: [literal] };
    const old = f.create(acp);
    const admitted = await old.service.captureInvocationOptions({});
    await writeFile(shim, '@"%dp0%\\entry-b.js" %*\n');
    const before = (await f.inspect(old, admitted)).preparedSpawn;
    assert.deepEqual(before.args, [a, literal]);
    assert.equal(before.shell, undefined);
    const after = (await f.inspect(f.create(acp))).preparedSpawn;
    assert.deepEqual(after.args, [b, literal]);
    assert.equal(after.shell, undefined);
  },
);

test(
  'Windows ACP pins the admitted shell for an ordinary batch launcher',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const f = await fixture(t, ['ComSpec']);
    const require = createRequire(import.meta.url);
    const fs = require('node:fs');
    const processes = require('node:child_process');
    const pathExists = fs.existsSync;
    const execute = processes.execSync;
    const paths = t.mock.method(fs, 'existsSync', (path) =>
      /[\\/]bash\.exe$/i.test(String(path)) ? false : pathExists(path),
    );
    const commands = t.mock.method(processes, 'execSync', (command, options) => {
      if (command === 'where bash') throw new Error('fixture models Windows without Git Bash');
      return execute(command, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      paths.mock.restore();
      commands.mock.restore();
      syncBuiltinESMExports();
    });
    const command = join(f.projectRoot, 'client.bat');
    const a = join(f.projectRoot, 'shell A', 'cmd.exe');
    const b = join(f.projectRoot, 'shell B', 'cmd.exe');
    await writeFile(command, '@echo off\r\nrem fixture, never executed\r\n');
    process.env.ComSpec = a;
    const member = f.create({ command, startupArgs: ['spaces & literal'] });
    const admitted = await member.service.captureInvocationOptions({});
    process.env.ComSpec = b;
    const plan = (await f.inspect(member, admitted)).preparedSpawn;
    assert.equal(plan.shell, a);
    assert.deepEqual(plan.args, ['"spaces ^& literal"']);
  },
);

test('cold ACP starts keep the admitted environment and refresh the next generation', async (t) => {
  const key = 'ROLE_AGENT_LAUNCH_MARKER';
  const lifecycle = 'CAT_CAFE_EXECUTION_ID';
  const f = await fixture(t, [key, lifecycle]);
  const config = { env: { [key]: '${ROLE_AGENT_LAUNCH_MARKER}' } };
  const acp = { command: process.execPath, startupArgs: [] };
  process.env[key] = 'admitted';
  const first = f.create(acp, config);
  const interrupted = first.service.captureInvocationOptions({});
  process.env[key] = 'changed-during-capture';
  await assert.rejects(interrupted, ExecutionAdmissionConflict);
  process.env[key] = 'admitted';
  process.env[lifecycle] = 'new-invocation-marker';
  const admitted = await first.service.captureInvocationOptions({});
  process.env[key] = 'changed-after-admission';
  const old = await f.inspect(first, admitted);
  assert.equal(old.preparedEnv[key], 'admitted');
  assert.equal(old.preparedEnv[lifecycle], undefined);
  await assert.rejects(first.service.captureInvocationOptions({}), ExecutionAdmissionConflict);
  const next = await f.inspect(f.create(acp, config));
  assert.equal(next.preparedEnv[key], 'changed-after-admission');
});
