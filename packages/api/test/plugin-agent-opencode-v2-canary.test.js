import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { readOpenCodeLocalSessions } from '../dist/domains/cats/services/session/import/OpenCodeLocalSessionIndex.js';
import { readOpenCodeLocalSessionOperation } from '../dist/domains/cats/services/session/import/OpenCodeLocalSessionWorker.js';
import { createAgentAdapterSessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-session-provider.js';
import {
  createOpenCodeV2CanaryTransport,
  openCodeV2CanaryRoleRef,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-v2-canary.js';
import { bindWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';

const pluginId = 'local.agent-opencode-run-json-candidate';
const contributionId = 'opencode-run-json';
const version = '0.1.0-alpha.1';
const contractVersion = '0.4.0-candidate.2';
const packageDigest = 'sha512-TL49D8APoD4fGpUW21dXrP37S9THNCbCikYNLnNm0nlrj6CU/jKAbnGNmbjv8eNXuPi7WfsGW35L6yQrk1hqYg==';
const instance = { pluginId, packageDigest };
const packageRecord = {
  pluginId,
  packageDigest,
  version,
  contractVersion,
  manifest: { pluginId, version, contractVersion, runtime: { transport: 'builtin', entrypoint: 'src/index.mjs' } },
  provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-opencode-run-json-candidate' },
};
const finalArgvDigest =
  'sha512-YM4uLtK1WGflKWbR2TnaAT+QsZDzQtFR4Ktzqe60wHzq42k/T9OFsu0n6lCzwnCpOtK/BMbeQyDia/kbBNyZJg==';
const finalArgvArchive = {
  instance: { ...instance, packageDigest: finalArgvDigest },
  packageRecord: {
    ...packageRecord,
    packageDigest: finalArgvDigest,
    version: '0.1.0-alpha.2',
    manifest: { ...packageRecord.manifest, version: '0.1.0-alpha.2' },
  },
};
const declaration = {
  id: contributionId,
  protocolVersion: 2,
  operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
};
const role = {
  clientId: 'opencode',
  carrier: 'cli',
  agentProvider: openCodeV2CanaryRoleRef,
  configurationSource: 'native_tool',
  mcpSupport: false,
};
const invocationId = 'fixture-turn';
const catId = 'fixture-cat';
const model = 'qa/fixture';
const nativeId = 'ses_realFixture1';
const signal = new AbortController().signal;

async function fixture({
  archive = { instance, packageRecord },
  ambient = false,
  existing = true,
  nativeDefault = false,
  inspectResume = async ({ sessionId, path }) => readOpenCodeLocalSessions(path, { sessionId }),
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencv2-')));
  const cwd = join(root, 'project');
  const profile = join(root, 'profile');
  const xdg = ambient ? join(profile, '.local', 'share') : join(root, 'data');
  const database = join(xdg, 'opencode', 'opencode.db');
  const config = join(root, '.cat-cafe', 'oc-config-fixture-cat-fixture-turn', 'opencode.json');
  await Promise.all([
    mkdir(cwd),
    ...(ambient ? [mkdir(profile, { recursive: true })] : []),
    ...(existing ? [mkdir(join(xdg, 'opencode'), { recursive: true })] : []),
    mkdir(dirname(config), { recursive: true }),
  ]);
  const instructions = join(dirname(config), 'system-prompt-l0.md');
  await writeFile(instructions, 'Frozen QA role instructions.');
  await writeFile(config, JSON.stringify({ instructions: [instructions, join(root, 'OPENCODE.md')] }));
  if (existing) {
    const sqlite = new DatabaseSync(database);
    sqlite.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, parent_id TEXT)');
    sqlite.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL)').run(nativeId, cwd, 42);
    sqlite.close();
  }
  const calls = [];
  const probes = [];
  const launches = [];
  const prepared = [];
  let currentRole = ambient ? { ...role, agentProvider: undefined, defaultModel: nativeDefault ? '' : model } : role;
  let probe = { standalone: true, approvalFlag: '--auto', cacheable: true };
  const env = ambient ? { HOME: cwd, USERPROFILE: profile } : { XDG_DATA_HOME: xdg };
  const resolve = createOpenCodeV2CanaryTransport({
    readEnvironment: () => env,
    readRole: () => currentRole,
    inspectResume,
    resolveExecutable: async () => ({ path: 'C:/fixture/opencode.exe', version: '2.4.4' }),
    probe: async (...args) => {
      probes.push(args);
      return probe;
    },
  });
  let request;
  const transport = resolve(archive, declaration, async (action, params, _signal, grant) => {
    calls.push({ action, params, grant });
    if (action === 'openSession')
      return {
        ok: true,
        binding: params.resume
          ? { state: 'bound', nativeSessionId: params.resume.nativeSessionId }
          : { state: 'pending_first_input' },
      };
    return grant.openProcess(request, signal);
  });
  const selectedModel = nativeDefault ? '' : model;
  const member = { sessionId: invocationId, instructions: 'QA role.', cwd, model: selectedModel };
  const resumeParams = (id = nativeId) => ({ ...member, resume: { nativeSessionId: id, onUnavailable: 'fail' } });
  const launch = {
    catId,
    durableSessionId: 'fixture-session',
    projectRoot: root,
    workingDirectory: cwd,
    executionPreferences: { clientId: 'opencode', model: selectedModel },
    openCodeInstructionsConfig: config,
    beforeProviderLaunch: async (input) => {
      prepared.push(input);
    },
  };
  const openContext = (id) => ({
    action: 'openSession',
    invocationId,
    cwd,
    ...(id ? { requestedNativeSessionId: id } : {}),
    nativeLaunch: launch,
  });
  const turnContext = { action: 'startTurn', invocationId, cwd, nativeLaunch: launch };
  const turnParams = { sessionId: invocationId, invocationId, prompt: '--literal prompt' };
  const job = {
    execution: { invocationId, catId },
    async take() {
      return {
        launch(plan) {
          launches.push(plan);
          return Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
          });
        },
      };
    },
  };
  const spawnTurn = async (args) => {
    request = { hostSessionId: invocationId, args };
    return (
      await bindWindowsProviderHostScope(async function* () {
        yield await transport('startTurn', turnParams, signal, turnContext);
      }, job).next()
    ).value;
  };
  const args = ['run', '--standalone', '--session', nativeId, '-m', model, '--format', 'json', '--', turnParams.prompt];
  return {
    root,
    cwd,
    config,
    database,
    resolve,
    transport,
    calls,
    probes,
    launches,
    prepared,
    env,
    member,
    resumeParams,
    openContext,
    turnContext,
    turnParams,
    spawnTurn,
    args,
    setProbe: (value) => {
      probe = value;
    },
    setRole: (value) => {
      currentRole = value;
    },
  };
}

test(
  'the pinned final-argv package supplies the complete command for its exact session',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture({ archive: finalArgvArchive });
    const approved = [...f.args.slice(0, -2), '--auto', ...f.args.slice(-2)];
    await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
    await f.spawnTurn(approved);
    assert.deepEqual(f.launches[0].args, approved);

    for (const invalid of [
      f.args,
      [...approved.slice(0, -2), '--auto', ...approved.slice(-2)],
      approved.map((arg) => (arg === nativeId ? 'ses_other' : arg)),
    ]) {
      await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
      await assert.rejects(f.spawnTurn(invalid), /argument.*grant/i);
    }
    assert.equal(f.launches.length, 1);
  },
);

test(
  'OpenCode archive version and digest must match each other and the installed instance',
  { skip: process.platform !== 'win32' },
  () => {
    const resolve = createOpenCodeV2CanaryTransport();
    const invoke = () => assert.fail('admission does not dispatch');
    for (const archive of [
      { instance, packageRecord: finalArgvArchive.packageRecord },
      { instance: finalArgvArchive.instance, packageRecord: { ...packageRecord, packageDigest: finalArgvDigest } },
      { ...finalArgvArchive, packageRecord: { ...finalArgvArchive.packageRecord, manifest: packageRecord.manifest } },
    ])
      assert.equal(resolve(archive, declaration, invoke), undefined);
  },
);

test('OpenCode detection reports the verified executable version', { skip: process.platform !== 'win32' }, async () => {
  for (const version of ['2.4.3', '2.4.4']) {
    const resolve = createOpenCodeV2CanaryTransport({
      resolveExecutable: async () => ({ path: 'C:/fixture/opencode.exe', version }),
    });
    const transport = resolve({ instance, packageRecord }, declaration, (_action, _params, signal, grant) =>
      grant.inspect(signal),
    );
    assert.deepEqual(await transport('detect', {}, signal), { status: 'ready', version });
  }
});

test('only the exact admitted OpenCode V2 archive and manifest resolve', { skip: process.platform !== 'win32' }, () => {
  const resolve = createOpenCodeV2CanaryTransport();
  const invoke = async () => assert.fail('admission does not invoke a module');
  const accepted = resolve({ instance, packageRecord }, declaration, invoke);
  assert.equal(accepted.sessionLifetime, 'turn');
  assert.equal(accepted.windowsProviderHosts, true);
  assert.equal(
    resolve({ instance, packageRecord: { ...packageRecord, packageDigest: 'sha512-wrong' } }, declaration, invoke),
    undefined,
  );
  assert.equal(
    resolve(
      {
        instance,
        packageRecord: {
          ...packageRecord,
          manifest: { ...packageRecord.manifest, runtime: { transport: 'builtin', entrypoint: 'other.mjs' } },
        },
      },
      declaration,
      invoke,
    ),
    undefined,
  );
  assert.equal(
    resolve({ instance, packageRecord }, { ...declaration, operations: [...declaration.operations, 'input'] }, invoke),
    undefined,
  );
});

test(
  'strict resume inspects the exact XDG database read-only before any Worker or Windows Job',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture();
    const before = await readFile(f.database);
    const missing = 'ses_missing';
    assert.equal(
      (await f.transport('openSession', f.resumeParams(missing), signal, f.openContext(missing))).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
    const otherCwd = join(f.root, 'other');
    await mkdir(otherCwd);
    const context = f.openContext(nativeId);
    context.cwd = otherCwd;
    context.nativeLaunch = { ...context.nativeLaunch, workingDirectory: otherCwd };
    assert.equal(
      (await f.transport('openSession', { ...f.resumeParams(), cwd: otherCwd }, signal, context)).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
    assert.deepEqual(
      f.calls.map(({ action, grant }) => [action, grant]),
      [['openSession', undefined]],
    );
    assert.deepEqual(await readFile(f.database), before);
  },
);

test(
  'OpenCode busy resume fails before prompt or replacement and can retry the same ID after idle',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture({
      inspectResume: async (input) => {
        const result = await readOpenCodeLocalSessionOperation(input);
        if (!result.ok) throw Object.assign(new Error('fixture read refused'), { code: result.code });
        return result.listing;
      },
    });
    const updateDatabase = (sql) => {
      const db = new DatabaseSync(f.database);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    updateDatabase(
      'ALTER TABLE session_v2 ADD COLUMN time_busy INTEGER; ALTER TABLE session_v2 ADD COLUMN time_idle INTEGER;',
    );
    updateDatabase(`UPDATE session_v2 SET time_busy = ${Date.now()}`);
    const before = await readFile(f.database);
    const provider = createAgentAdapterSessionProvider(
      async (action, ...args) => (action === 'describe' ? { title: 'Fixture OpenCode' } : f.transport(action, ...args)),
      signal,
      false,
      catId,
    );
    const launch = f.openContext(nativeId).nativeLaunch;
    const bridge = new AgentSessionBridgeService({
      catId,
      provider,
      requireExactResume: true,
      passHostOptions: true,
      resolveHostSession: () => ({ sessionId: invocationId, resumeNativeSessionId: nativeId }),
    });
    const events = await Array.fromAsync(
      bridge.invoke('fixture prompt', {
        invocationId,
        workingDirectory: f.cwd,
        hostSessionId: launch.durableSessionId,
        executionAccountProjectRoot: launch.projectRoot,
        executionPreferences: launch.executionPreferences,
        callbackEnv: { CAT_CAFE_OC_INSTRUCTIONS_ONLY: '1', OPENCODE_CONFIG: f.config },
      }),
    );
    assert.deepEqual(
      events.map(({ type, errorCode }) => [type, errorCode]),
      [
        ['error', 'session_busy'],
        ['done', 'session_busy'],
      ],
    );
    assert.match(events[0].error, /OpenCode.*重试/u);

    const other = join(f.root, 'other');
    await mkdir(other);
    const context = f.openContext(nativeId);
    context.cwd = other;
    context.nativeLaunch = { ...context.nativeLaunch, workingDirectory: other };
    assert.equal(
      (await f.transport('openSession', { ...f.resumeParams(), cwd: other }, signal, context)).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(await readFile(f.database), before);

    updateDatabase('UPDATE session_v2 SET time_idle = time_busy');
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
  },
);

test(
  'restores OpenCode 2.4.3 headless defaults through the matching invocation Job',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture();
    await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
    await f.spawnTurn(f.args);
    assert.equal(f.probes.length, 1);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.launches[0].args, [...f.args.slice(0, -2), '--auto', ...f.args.slice(-2)]);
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
  async () => {
    const ambiguous = await fixture();
    ambiguous.env.OPENCODE_DB = 'alternate.db';
    await assert.rejects(
      ambiguous.transport('openSession', ambiguous.resumeParams(), signal, ambiguous.openContext(nativeId)),
      /data authority is ambiguous/,
    );
    assert.deepEqual(ambiguous.calls, []);
    const invalid = await fixture();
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
  async () => {
    const invalidArgv = await fixture();
    await invalidArgv.transport('openSession', invalidArgv.resumeParams(), signal, invalidArgv.openContext(nativeId));
    const forged = [...invalidArgv.args.slice(0, -2), '--auto', ...invalidArgv.args.slice(-2)];
    await assert.rejects(invalidArgv.spawnTurn(forged), /argument.*grant/i);
    assert.deepEqual(invalidArgv.probes, []);
    assert.deepEqual(invalidArgv.launches, []);
    const sharedServer = await fixture();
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
      const unsupported = await fixture();
      unsupported.setProbe(probe);
      await unsupported.transport('openSession', unsupported.resumeParams(), signal, unsupported.openContext(nativeId));
      await assert.rejects(unsupported.spawnTurn(unsupported.args), /capability.*match/i);
      assert.deepEqual(unsupported.launches, []);
    }
    const disabled = await fixture();
    await disabled.transport('openSession', disabled.resumeParams(), signal, disabled.openContext(nativeId));
    disabled.setRole(undefined);
    await assert.rejects(disabled.spawnTurn(disabled.args), /active OpenCode canary/i);
    assert.deepEqual(disabled.launches, []);
  },
);

test(
  'role CLI overrides and read-only execution cannot acquire the headless default',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture();
    const open = (context) => f.transport('openSession', f.resumeParams(), signal, context);
    await assert.rejects(
      open({ ...f.openContext(nativeId), toolExecutionPolicy: { mode: 'read_only' } }),
      /frozen execution coordinates unavailable/,
    );
    f.setRole({ ...role, cliConfigArgs: ['--auto'] });
    await assert.rejects(open(f.openContext(nativeId)), /active OpenCode canary/i);
    f.setRole(role);
    f.env.OPENCODE_PERMISSION = '{"*":"allow"}';
    await assert.rejects(open(f.openContext(nativeId)), /data authority is ambiguous/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
  },
);

test(
  'the implicit Windows role uses USERPROFILE when XDG is absent on the first turn and on exact resume',
  { skip: process.platform !== 'win32' },
  async () => {
    const first = await fixture({ ambient: true, existing: false });
    const newBinding = await first.transport('openSession', first.member, signal, first.openContext());
    assert.deepEqual(newBinding, { ok: true, binding: { state: 'pending_first_input' } });
    const freshArguments = ['run', '--standalone', '-m', model, '--format', 'json', '--', first.turnParams.prompt];
    await first.spawnTurn(freshArguments);
    assert.equal(first.launches[0].env.XDG_DATA_HOME, join(first.env.USERPROFILE, '.local', 'share'));
    assert.deepEqual(first.launches[0].args, freshArguments.toSpliced(-2, 0, '--auto'));

    const old = await fixture({ ambient: true });
    const oldBinding = await old.transport('openSession', old.resumeParams(), signal, old.openContext(nativeId));
    assert.deepEqual(oldBinding, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
    await old.spawnTurn(old.args);
    assert.equal(old.launches[0].env.XDG_DATA_HOME, join(old.env.USERPROFILE, '.local', 'share'));
    assert.ok(old.launches[0].args.includes(nativeId));
  },
);

test(
  'explicit Run JSON with the ambient Windows profile rejects interactive approval before any native launch',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture({ ambient: true });
    f.setRole({ ...role, executionApproval: 'ask_user' });
    await assert.rejects(
      f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId)),
      /active OpenCode canary/i,
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
  },
);

test(
  'an explicitly bound OpenCode profile owns exact resume even when global XDG points elsewhere',
  { skip: process.platform !== 'win32' },
  async () => {
    const f = await fixture();
    const data = f.env.XDG_DATA_HOME;
    const unrelated = join(f.root, 'other-data');
    await mkdir(unrelated);
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = unrelated;
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = 'relative-profile';
    await assert.rejects(
      f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId)),
      /data authority is ambiguous/,
    );
    f.env.XDG_DATA_HOME = unrelated;
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = data;
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
    await f.spawnTurn(f.args);
    assert.equal(f.probes[0][2].XDG_DATA_HOME, data);
    assert.equal(f.launches[0].env.XDG_DATA_HOME, data);
    assert.equal(f.launches[0].env.CAT_CAFE_OPENCODE_DATA_HOME, undefined);
  },
);

for (const ambient of [false, true]) {
  test(
    'an ' + (ambient ? 'implicit' : 'explicit') + ' OpenCode plugin role can leave the model to the native CLI',
    { skip: process.platform !== 'win32' },
    async () => {
      const f = await fixture({ ambient, nativeDefault: true });
      const binding = await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
      assert.equal(binding.binding.nativeSessionId, nativeId);
      const args = ['run', '--standalone', '--session', nativeId, '--format', 'json', '--', f.turnParams.prompt];
      await f.spawnTurn(args);
      assert.deepEqual(f.launches[0].args, args.toSpliced(-2, 0, '--auto'));
      assert.equal(f.prepared[0].runtime.model, undefined);
    },
  );
}
