import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createOpenCodeRunJsonTransport } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-run-json-transport.js';
import {
  admission,
  declaration,
  fixture,
  nativeId,
  role,
  signal,
} from './helpers/open-code-run-json-transport-fixture.js';

const { instance, packageRecord } = admission;

test(
  'the pinned final-argv package supplies the complete command for its exact session',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const approved = f.args;
    await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
    await f.spawnTurn(approved);
    assert.deepEqual(f.launches[0].args, approved);

    for (const invalid of [
      approved.filter((arg) => arg !== '--auto'),
      [...approved.slice(0, -2), '--auto', ...approved.slice(-2)],
      approved.map((arg) => (arg === nativeId ? 'ses_other' : arg)),
    ]) {
      await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
      await assert.rejects(f.spawnTurn(invalid), /argument.*grant/i);
    }
    assert.equal(f.launches.length, 1);
  },
);

test('OpenCode native launch rejects local provenance and mismatched bundled bytes', () => {
  const resolve = createOpenCodeRunJsonTransport();
  const invoke = () => assert.fail('admission does not dispatch');
  for (const archive of [
    { instance, packageRecord: { ...packageRecord, provenance: { kind: 'local-archive' } } },
    { instance, packageRecord: { ...packageRecord, packageDigest: 'wrong-instance-digest' } },
    {
      instance: { ...instance, packageDigest: 'wrong-archive-digest' },
      packageRecord: { ...packageRecord, packageDigest: 'wrong-archive-digest' },
    },
  ]) {
    assert.equal(resolve(archive, declaration, invoke), undefined);
  }
});

test('OpenCode detection reports the verified executable version', { skip: process.platform !== 'win32' }, async () => {
  for (const version of ['2.4.3', '2.4.4']) {
    const resolve = createOpenCodeRunJsonTransport({
      resolveExecutable: async () => ({ path: 'C:/fixture/opencode.exe', version }),
    });
    const transport = resolve({ instance, packageRecord }, declaration, (_action, _params, signal, grant) =>
      grant.inspect(signal),
    );
    assert.deepEqual(await transport('detect', {}, signal), { status: 'ready', version });
  }
});

test('only the official OpenCode Run JSON contribution resolves with the Windows Job lifetime', () => {
  const resolve = createOpenCodeRunJsonTransport();
  const invoke = async () => assert.fail('admission does not invoke a module');
  const accepted = resolve(admission, declaration, invoke);
  assert.equal(accepted.sessionLifetime, 'turn');
  assert.equal(accepted.windowsProviderHosts, true);
  assert.equal(resolve(admission, { ...declaration, id: 'undeclared-contribution' }, invoke), undefined);
  assert.equal(resolve(admission, { ...declaration, carriers: ['acp'] }, invoke), undefined);
});

test(
  'restores OpenCode 2.4.3 headless defaults through the matching invocation Job',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
    await f.spawnTurn(f.args);
    assert.equal(f.probes.length, 1);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.launches[0].args, f.args);
    assert.equal(f.launches[0].cwd, f.cwd);
    assert.equal(f.launches[0].env.OPENCODE_CONFIG, f.config);
    assert.equal(f.launches[0].env.XDG_DATA_HOME, f.env.XDG_DATA_HOME);
    assert.deepEqual(f.prepared[0].nativeInstructions, [
      { body: 'Frozen QA role instructions.', injectionDecision: 'runtime_config_instruction' },
    ]);
  },
);

test(
  'ambiguous storage and an unverified role config cannot reach the candidate process',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const ambiguous = await fixture(t);
    ambiguous.env.OPENCODE_DB = 'alternate.db';
    await assert.rejects(
      ambiguous.transport('openSession', ambiguous.resumeParams(), signal, ambiguous.openContext(nativeId)),
      /data authority is ambiguous/,
    );
    assert.deepEqual(ambiguous.calls, []);
    const invalid = await fixture(t);
    await invalid.transport('openSession', invalid.resumeParams(), signal, invalid.openContext(nativeId));
    await writeFile(invalid.config, JSON.stringify({ instructions: [] }));
    await assert.rejects(invalid.spawnTurn(invalid.args), /role instructions differ/);
    assert.deepEqual(invalid.probes, []);
    assert.deepEqual(invalid.launches, []);
  },
);

test(
  'forged argv, changed roles and incompatible probe semantics fail before native launch',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const invalidArgv = await fixture(t);
    await invalidArgv.transport('openSession', invalidArgv.resumeParams(), signal, invalidArgv.openContext(nativeId));
    const forged = [...invalidArgv.args.slice(0, -2), '--auto', ...invalidArgv.args.slice(-2)];
    await assert.rejects(invalidArgv.spawnTurn(forged), /argument.*grant/i);
    assert.deepEqual(invalidArgv.probes, []);
    assert.deepEqual(invalidArgv.launches, []);
    const sharedServer = await fixture(t);
    await sharedServer.transport(
      'openSession',
      sharedServer.resumeParams(),
      signal,
      sharedServer.openContext(nativeId),
    );
    await assert.rejects(sharedServer.spawnTurn(['run', '--server', 'elsewhere', '--', 'hello']), /argument.*grant/i);
    assert.deepEqual(sharedServer.launches, []);
    for (const probe of [
      { standalone: true },
      { standalone: true, approvalFlag: '--yolo' },
      { standalone: false, approvalFlag: '--auto' },
      { standalone: true, approvalFlag: '--auto', cacheable: false },
    ]) {
      const unsupported = await fixture(t);
      unsupported.setProbe(probe);
      await unsupported.transport('openSession', unsupported.resumeParams(), signal, unsupported.openContext(nativeId));
      await assert.rejects(unsupported.spawnTurn(unsupported.args), /capability.*match/i);
      assert.deepEqual(unsupported.launches, []);
    }
    const disabled = await fixture(t);
    await disabled.transport('openSession', disabled.resumeParams(), signal, disabled.openContext(nativeId));
    disabled.setRole(undefined);
    await assert.rejects(disabled.spawnTurn(disabled.args), /active OpenCode adapter/i);
    assert.deepEqual(disabled.launches, []);
  },
);

test(
  'role CLI overrides and read-only execution cannot acquire the headless default',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const open = (context) => f.transport('openSession', f.resumeParams(), signal, context);
    await assert.rejects(
      open({ ...f.openContext(nativeId), toolExecutionPolicy: { mode: 'read_only' } }),
      /frozen execution coordinates unavailable/,
    );
    f.setRole({ ...role, cliConfigArgs: ['--auto'] });
    await assert.rejects(open(f.openContext(nativeId)), /active OpenCode adapter/i);
    f.setRole(role);
    f.env.OPENCODE_PERMISSION = '{"*":"allow"}';
    await assert.rejects(open(f.openContext(nativeId)), /data authority is ambiguous/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
  },
);

test(
  'explicit Run JSON with the ambient Windows profile rejects interactive approval before any native launch',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, { ambient: true });
    f.setRole({ ...role, executionApproval: 'ask_user' });
    await assert.rejects(
      f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId)),
      /active OpenCode adapter/i,
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
  },
);

for (const ambient of [false, true]) {
  test(
    'an ' + (ambient ? 'implicit' : 'explicit') + ' OpenCode plugin role can leave the model to the native CLI',
    { skip: process.platform !== 'win32' },
    async (t) => {
      const f = await fixture(t, { ambient, nativeDefault: true });
      const binding = await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
      assert.equal(binding.binding.nativeSessionId, nativeId);
      const args = [
        'run',
        '--standalone',
        '--session',
        nativeId,
        '--format',
        'json',
        '--auto',
        '--',
        f.turnParams.prompt,
      ];
      await f.spawnTurn(args);
      assert.deepEqual(f.launches[0].args, args);
      assert.equal(f.prepared[0].runtime.model, undefined);
    },
  );
}
