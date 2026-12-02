import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { grantAgentAdapterKimiPrint } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { resolveKimiAdapterAccount } from '../dist/domains/plugin/declared/agent-adapter-native/kimi-adapter-account.js';

test('only explicitly selected local CLI authentication can prepare a text session without a managed account', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kimi-local-member-'));
  const home = join(root, 'native');
  await mkdir(home);
  for (const [key, value] of Object.entries({ KIMI_CODE_HOME: home, CAT_CAFE_DATA_DIR: join(root, 'data') })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const config = join(home, 'config.toml');
  const initial = 'default_model = "fixture/model"\n';
  await writeFile(config, initial);
  const activation = new AbortController();
  t.after(() => activation.abort());
  const scope = { sessionId: 'host-fixture', cwd: root, model: 'fixture/model', instructions: 'fixture role' };
  const request = (preferences, requiredTools) =>
    grantAgentAdapterKimiPrint({
      catId: 'fixture',
      action: 'openSession',
      activationSignal: activation.signal,
      hostSession: {
        ...scope,
        hostOptions: { executionAccountProjectRoot: root, executionPreferences: preferences, requiredTools },
      },
    });
  const native = { configurationSource: 'native_tool', nativeAuthentication: true, model: scope.model };
  assert.equal(request(undefined), undefined);
  assert.equal(request({ ...native, nativeAuthentication: false }), undefined);
  assert.equal(request({ ...native, configurationSource: 'managed_account' }), undefined);
  assert.equal(request(native, ['read_workspace_file']), undefined);
  const result = await request(native).prepare(
    { hostSessionId: scope.sessionId, instructions: scope.instructions },
    activation.signal,
  );
  assert.match(await readFile(result.agentFile, 'utf8'), /tools: \[\]\r?\nsubagents: \[\]/);
  assert.equal(await readFile(config, 'utf8'), initial);
  const before = await resolveKimiAdapterAccount(root, undefined, scope.model);
  assert.equal(before.authType, 'native_tool');
  assert.deepEqual(Object.keys(before).sort(), ['authType', 'cliHome', 'revision']);
  await writeFile(config, `${initial}# independently changed configuration\n`);
  const after = await resolveKimiAdapterAccount(root, undefined, scope.model);
  assert.notEqual(after.revision, before.revision);
});

test('installs native workspace hooks before taking the Kimi session account revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kimi-workspace-prepare-'));
  const home = join(root, 'native');
  await mkdir(home);
  const config = join(home, 'config.toml');
  await writeFile(config, 'default_model = "fixture/model"\n');
  const previousData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
  const activation = new AbortController();
  t.after(() => {
    activation.abort();
    if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousData;
  });

  const scope = { sessionId: 'host-fixture', cwd: root, model: '', instructions: 'fixture role' };
  const request = {
    catId: 'fixture',
    activationSignal: activation.signal,
    hostSession: {
      ...scope,
      hostOptions: {
        executionAccountProjectRoot: root,
        executionPreferences: { configurationSource: 'native_tool', nativeAuthentication: true },
        frozenKimiMcpConfig: { nativeDirectory: home, denialLayers: [] },
      },
    },
  };
  const grant = grantAgentAdapterKimiPrint({ ...request, action: 'openSession' });
  const before = await resolveKimiAdapterAccount(root, undefined, '', home);
  const result = await grant.prepare(
    { hostSessionId: scope.sessionId, instructions: scope.instructions },
    activation.signal,
  );
  assert.ok(result.agentFile);
  assert.match(await readFile(config, 'utf8'), /# BEGIN CAT CAFE SECRET HOOKS/);
  const prepared = await resolveKimiAdapterAccount(root, undefined, '', home);
  assert.notEqual(prepared.revision, before.revision);
  await grant.prepare({ hostSessionId: scope.sessionId, instructions: scope.instructions }, activation.signal);
  assert.equal((await resolveKimiAdapterAccount(root, undefined, '', home)).revision, prepared.revision);

  const rejected = [];
  const startTurn = () =>
    grantAgentAdapterKimiPrint({
      ...request,
      action: 'startTurn',
      hostSession: {
        ...request.hostSession,
        prompt: 'isolated prompt',
        recordNativeLaunchRejected: (reason) => rejected.push(reason),
      },
    });
  const turn = startTurn();
  const run = async (target) =>
    Array.fromAsync(await target.run({ hostSessionId: scope.sessionId, args: [] }, activation.signal));
  const denial = 'Kimi account is unavailable or changed';
  await writeFile(config, `${await readFile(config, 'utf8')}\n# independent account change\n`);
  assert.deepEqual(rejected, []);
  await assert.rejects(() => run(turn), { message: denial });
  assert.deepEqual(rejected, [denial]);
  await assert.rejects(() => run(turn), { message: denial });
  assert.deepEqual(rejected, [denial]);

  const withoutConfig = startTurn();
  await rename(config, join(home, 'withheld-config.toml'));
  await assert.rejects(() => run(withoutConfig), { message: denial });
  await assert.rejects(() => run(withoutConfig), { message: denial });
  assert.deepEqual(rejected, [denial, denial]);
});
