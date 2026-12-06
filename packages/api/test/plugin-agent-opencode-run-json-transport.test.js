import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOpenCodeRunJsonTransport } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-run-json-transport.js';
import {
  parseOpenCodeVersion,
  resolveOpenCodeExecutable,
} from '../dist/domains/plugin/declared/agent-adapter-native/opencode-run-json-execution.js';
import {
  admission,
  declaration,
  fixture,
  invocationId,
  model,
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
  for (const version of ['2.4.3', '2.4.4', '2.11.0', '3.0.0']) {
    const resolve = createOpenCodeRunJsonTransport({
      resolveExecutable: async () => ({ path: 'C:/fixture/opencode.exe', version }),
    });
    const transport = resolve({ instance, packageRecord }, declaration, (_action, _params, signal, grant) =>
      grant.inspect(signal),
    );
    assert.deepEqual(await transport('detect', {}, signal), { status: 'ready', version });
  }
});

test('version gate accepts a real compatible banner and rejects lower and unrelated versions', async (t) => {
  assert.equal(parseOpenCodeVersion('opencode v2.4.3\n'), '2.4.3');
  assert.equal(parseOpenCodeVersion('noise 2.23.0\nopencode v2.11.0'), '2.11.0');
  for (const value of ['opencode v2.4.2', 'dependency 3.2.0', 'opencode v2.5.0-preview.1']) {
    assert.equal(parseOpenCodeVersion(value), undefined);
  }
  const f = await fixture(t);
  const binary = join(f.root, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  await writeFile(binary, 'synthetic executable path', { mode: 0o700 });
  const observed = [];
  const probe = async (path, _signal, parse, options) => {
    observed.push({ path, options });
    return parse('opencode v2.11.0');
  };
  assert.deepEqual(await resolveOpenCodeExecutable(binary, signal, probe), { path: binary, version: '2.11.0' });
  assert.deepEqual(observed, [{ path: binary, options: { isolatedEnv: true } }]);
  await assert.rejects(resolveOpenCodeExecutable(f.root, signal, probe), /path is not verified/);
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
  'role CLI overrides and unsupported policies cannot acquire the headless default',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const open = (context) => f.transport('openSession', f.resumeParams(), signal, context);
    await assert.rejects(
      open({ ...f.openContext(nativeId), toolExecutionPolicy: { mode: 'plugin_native' } }),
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

test(
  'the official Run JSON grant requires an actual restricted read-only launch',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    f.setProbe({ standalone: true, approvalFlag: '--auto' });
    const toolExecutionPolicy = { mode: 'read_only' };
    await f.transport('openSession', f.resumeParams(), signal, { ...f.openContext(nativeId), toolExecutionPolicy });
    await f.driveTurn({ ...f.turnContext, toolExecutionPolicy }, async (grant) => {
      assert.deepEqual(await grant.prepare({ hostSessionId: invocationId }, signal), { readOnly: true });
      await assert.rejects(
        grant.openProcess({ hostSessionId: invocationId, args: f.args }, signal),
        /arguments are outside/,
      );
      const args = [
        'run',
        '--standalone',
        '--agent',
        'cat-cafe-read-only',
        '--session',
        nativeId,
        '-m',
        model,
        '--format',
        'json',
        '--',
        f.turnParams.prompt,
      ];
      await grant.openProcess({ hostSessionId: invocationId, args }, signal);
      const policy = JSON.parse(f.launches[0].env.OPENCODE_CONFIG_CONTENT);
      const permits = (action) =>
        policy.permissions.findLast((entry) => entry.action === action || entry.action === '*').effect;
      assert.equal(permits('read'), 'allow');
      assert.equal(permits('edit'), 'deny');
      assert.equal(permits('shell'), 'deny');
      assert.deepEqual(policy.agents['cat-cafe-read-only'].permissions, policy.permissions);
      assert.equal(policy.policies.find((rule) => rule.action === 'mcp.use').effect, 'deny');
      assert.equal(f.launches[0].env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
      assert.equal(f.prepared[0].runtime.toolExecutionPolicy, 'read_only');
    });
  },
);

test(
  'post-tool grant needs real same-session evidence and cleans the primary Job before one continuation',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const f = await fixture(t);
    f.setProbe({ standalone: true, approvalFlag: '--auto' });
    await f.transport('openSession', f.member, signal, f.openContext());
    await f.driveTurn(f.turnContext, async (grant) => {
      const finalPrompt =
        'The previous OpenCode turn stopped after a tool call. Do not call any tools. Use the result already in this session to write the final answer. If the result is insufficient, state the limitation.';
      const finalArgs = [
        'run',
        '--standalone',
        '--agent',
        'cat-cafe-no-tool-finalizer',
        '--session',
        nativeId,
        '-m',
        model,
        '--format',
        'json',
        '--',
        finalPrompt,
      ];
      const launch = (args) => grant.openProcess({ hostSessionId: invocationId, args }, signal);
      const first = await launch(f.args.filter((arg, index) => index !== 2 && index !== 3));
      await assert.rejects(launch(finalArgs), /arguments are outside/);
      const output = Array.fromAsync(first.stdout);
      f.children[0].stdout.end(
        JSON.stringify({ type: 'tool_use', sessionID: nativeId, part: { tool: 'read' } }) + '\n',
      );
      f.children[0].emit('exit', 0, null);
      assert.equal((await output).length, 1);
      assert.deepEqual(await Array.fromAsync(first.exit), [{ code: 0, signal: null }]);
      await assert.rejects(
        launch(finalArgs.map((arg) => (arg === nativeId ? 'ses_other' : arg))),
        /arguments are outside/,
      );
      await launch(finalArgs);
      await assert.rejects(launch(finalArgs), /arguments are outside/);
      assert.deepEqual(f.closedJobs, [0]);
      assert.equal(f.launches.length, 2);
      assert.deepEqual(f.launches[1].args, finalArgs);
      const policy = JSON.parse(f.launches[1].env.OPENCODE_CONFIG_CONTENT);
      assert.deepEqual(policy.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
      assert.deepEqual(policy.agents['cat-cafe-no-tool-finalizer'].permissions, policy.permissions);
      assert.equal(policy.policies.find((rule) => rule.action === 'tool.use').effect, 'deny');
      assert.equal(f.prepared[1].boundaryReason, 'provider_continuation');
      assert.equal(f.prepared[1].message.injectionDecision, 'post_tool_finalizer');
    });
  },
);
