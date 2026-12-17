import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { agentAdapterDeclaration, agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterProcess } from '../../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentAdapterV2Access } from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import {
  createDeclaredNativeControls,
  createProcessNativeControls,
} from '../../../dist/domains/plugin/declared/agent-adapter/declared-native-controls.js';
import { inspectAgentExistingProfile } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-existing-profile-acl.js';
import {
  admitsAgentLaunchPlans,
  captureAgentLaunchInput,
  createAgentLaunchHome,
  createAgentLaunchInspection,
  createAgentLaunchProcess,
  materializeAgentLaunchArguments,
  openAgentNativeProfile,
  readAgentAssetPaths,
  verifyPlanExecutable,
} from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-transport.js';
import { openDeclaredAgentConnection } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { declaredDiscoveryProcess } from '../../../dist/domains/plugin/declared/agent-adapter/launch/declared-discovery-process.js';
import {
  captureDeclaredReadonlyOutput,
  resolveDeclaredReadonlyLaunch,
} from '../../../dist/domains/plugin/declared/agent-adapter/launch/declared-readonly-process.js';
import { projectNativeLaunch } from '../../../dist/domains/plugin/declared/agent-adapter/launch/project-agent-native-launch.js';
import { readWindowsJobNamesLinkedToSync } from '../../../dist/utils/windows-job-execution-links.js';
import { queryWindowsJobStopEvidence, readWindowsJobOwnerRecords } from '../../../dist/utils/windows-job-owner.js';
import { ensureCatRegistryPopulated } from '../../helpers/agent-registry-helpers.js';

const node = agentAdapterLaunchPlanSchema.parse({
  id: 'fixture',
  action: 'openSession',
  executable: { source: 'path', command: basename(process.execPath) },
  args: [
    '-e',
    'console.log(JSON.stringify({cwd: process.cwd(), home: process.env.HOME, secret: process.env.S1_2_UNRELATED_SECRET, model: process.argv[1]})); console.error("Authorization: Bearer fixture-private-value")',
    { input: 'model' },
  ],
  cwd: 'workspace',
  transport: 'stdio',
});

test('only the catalog admission can grant a declared native process for the current digest', () => {
  const instance = { pluginId: 'catalog.fixture', packageDigest: 'exact', lifecycleState: 'installed' } as const;
  const record = {
    ...instance,
    packageState: 'installed',
    provenance: { kind: 'catalog', catalogId: instance.pluginId, packageName: 'fixture' },
  } as const;
  assert.equal(admitsAgentLaunchPlans(instance, record), true);
  assert.equal(admitsAgentLaunchPlans(instance, { ...record, packageDigest: 'previous' }), false);
  assert.equal(admitsAgentLaunchPlans({ ...instance, lifecycleState: 'retired' }, record), false);
  assert.equal(admitsAgentLaunchPlans(instance, { ...record, provenance: { kind: 'local-archive' } }), false);
  assert.equal(
    agentAdapterLaunchPlanSchema.safeParse({
      ...node,
      executable: { source: 'package', command: '../tool.exe' },
    }).success,
    false,
  );
  const existingProfile = {
    homeEnvironment: 'CLAUDE_HOME',
    homeDirectory: '.claude',
    profileFiles: [],
    userFiles: [],
    workspaceConfigDirectory: '.claude',
    workspaceFiles: [],
    stateDirectory: 'claude-profile',
    allowLocalReader: true,
  };
  assert.equal(
    agentAdapterLaunchPlanSchema.safeParse({
      ...node,
      executable: {
        source: 'packageNode',
        command: 'helper.mjs',
        nativeInput: { existingProfile: { ...existingProfile, localReadOnlyGroup: 'CodexSandboxUsers' } },
      },
    }).success,
    true,
  );
  assert.equal(
    agentAdapterLaunchPlanSchema.safeParse({
      ...node,
      executable: {
        source: 'packageNode',
        command: 'helper.mjs',
        nativeInput: { existingProfile: { ...existingProfile, localReadOnlyGroup: '$(Get-LocalGroup)' } },
      },
    }).success,
    false,
  );
});

test('declared native controls bind an exact workspace, source and target', async (t) => {
  await ensureCatRegistryPopulated();
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'Declared-Rotation-')));
  const other = await mkdtemp(join(tmpdir(), 'declared-rotation-other-'));
  t.after(() => Promise.all([workspace, other].map((path) => rm(path, { recursive: true, force: true }))));
  const role = catRegistry.tryGet('opus')?.config;
  assert.ok(role);
  const implementationKey = 'plugin:catalog.fixture/agent';
  const sessionId = 'original';
  const boundary = {
    v: 1 as const,
    clientId: role.clientId,
    carrier: role.carrier ?? 'undeclared',
    accountRef: role.accountRef ?? null,
    workspaceRoot: workspace,
    projectRoot: process.platform === 'win32' ? workspace.toLowerCase() : workspace,
    implementationKey,
    implementationGeneration: 'fixture',
  };
  const scope = {
    userId: 'operator',
    source: {
      threadId: 'source',
      durableSessionId: 'source-durable',
      workingDirectory: workspace,
      hostExecutionBoundary: boundary,
    },
  };
  const target = { threadId: 'target', durableSessionId: 'target-durable', workingDirectory: workspace };
  const owned = { runtimeSessionId: sessionId, eventId: 'manual', evidenceRef: 'evidence' };
  let observed = { ...owned, runtimeSessionId: 'foreign' };
  let calls = 0;
  const controls = createDeclaredNativeControls({
    catId: role.id,
    implementationKeys: [implementationKey],
    pattern: '^[a-z]+$',
    source: 'opencode_acp',
    plans: [
      { ...node, action: 'fork' },
      { ...node, action: 'compact', mode: 'read_only' },
    ],
    lifetime: new AbortController().signal,
    async invoke(action, params, context, signal) {
      calls++;
      assert.equal(params.sessionId, sessionId);
      assert.equal(context.controlSourceSession, 'source-durable');
      assert.equal(context.profileProjectRoot, workspace);
      if (action === 'fork') {
        assert.deepEqual(context.controlTarget, { threadId: 'target', durableSessionId: 'target-durable' });
        return { sourceRuntimeSessionId: sessionId, forkedRuntimeSessionId: 'forked' };
      }
      assert.equal(context.controlReadOnly, true);
      await context.publishCompaction?.(observed, signal);
      return observed;
    },
  });
  const input = { sessionId, invocationId: 'control', timeoutMs: 5000 };
  await assert.rejects(
    controls?.requestNativeFork?.({ ...input, scope: { ...scope, target: { ...target, workingDirectory: other } } }),
    /workspace is outside/,
  );
  assert.equal(calls, 0);
  assert.equal(
    (await controls?.requestNativeFork?.({ ...input, scope: { ...scope, target } }))?.forkedRuntimeSessionId,
    'forked',
  );
  await assert.rejects(controls?.requestNativeCompaction?.({ ...input, scope }), /outside its admitted session/);
  observed = owned;
  assert.deepEqual(await controls?.requestNativeCompaction?.({ ...input, scope }), owned);

  const processInput = { ...input, timeoutMs: 30_000 };
  let authorized = 0;
  const processControls = createProcessNativeControls({
    catId: role.id,
    implementationKeys: [implementationKey],
    carrier: role.carrier,
    clientId: role.clientId,
    pattern: '^[a-z]+$',
    async invoke(action, parameters, signal, native) {
      const open = native.withControlProcess;
      assert.ok(open);
      assert.equal(parameters.sessionId, sessionId);
      const run = async () =>
        action === 'fork'
          ? {
              sourceRuntimeSessionId: sessionId,
              forkedRuntimeSessionId: 'forked',
              source: 'codex_app_server',
              observedAt: 1,
            }
          : { runtimeSessionId: sessionId };
      const response = open(signal, run);
      await assert.rejects(open(signal, run), /already_dispatched/);
      return response;
    },
    async withAccountProcess(_member, request, signal, run) {
      authorized++;
      assert.equal(request.cwd, workspace);
      signal.throwIfAborted();
      return run({
        process: {
          stdout: (async function* () {})(),
          stderr: (async function* () {})(),
          async write() {},
          async endInput() {},
          async terminate() {},
          exit: (async function* () {})(),
        },
        account: { mode: 'auto', cwd: workspace, stateDirectory: workspace },
      });
    },
  });
  assert.ok(processControls?.requestNativeFork && processControls.requestNativeStatus);
  await assert.rejects(
    processControls.requestNativeFork({
      ...processInput,
      scope: { ...scope, target: { ...target, workingDirectory: other } },
    }),
    /outside its admitted scope/,
  );
  await assert.rejects(
    processControls.requestNativeFork({
      ...processInput,
      scope: {
        ...scope,
        source: { ...scope.source, hostExecutionBoundary: { ...boundary, implementationKey: 'foreign' } },
        target,
      },
    }),
    /session is unavailable/,
  );
  assert.equal(authorized, 0);
  assert.equal(
    (await processControls.requestNativeFork({ ...processInput, scope: { ...scope, target } })).forkedRuntimeSessionId,
    'forked',
  );
  assert.equal(
    (await processControls.requestNativeStatus({ ...processInput, cwd: workspace })).runtimeSessionId,
    sessionId,
  );
  assert.equal(authorized, 2);
});

test('the process projection accepts a declared selector, not Worker launch authority', async () => {
  const signal = new AbortController().signal;
  const open = projectAgentAdapterProcess(
    async () => {
      throw new Error('scope reached');
    },
    signal,
    signal,
  );
  await assert.rejects(open({ hostSessionId: 'session', planId: 'fixture' }, signal), /scope reached/);
  await assert.rejects(
    open(
      {
        hostSessionId: 'session',
        planId: 'fixture',
        args: ['different'],
        command: process.execPath,
      },
      signal,
    ),
    (error: Error) => error.name === 'ZodError',
  );
});

test(
  'a configured-profile plan opens the historical member directory for the signed helper',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-configured-profile-fixture-')));
    const workspace = join(root, 'workspace');
    const packageRoot = join(root, 'package');
    const profileRoot = join(root, 'saved-profiles');
    const previous = process.env.CAT_CAFE_FIXTURE_PROFILE_ROOT;
    process.env.CAT_CAFE_FIXTURE_PROFILE_ROOT = profileRoot;
    t.after(async () => {
      if (previous === undefined) delete process.env.CAT_CAFE_FIXTURE_PROFILE_ROOT;
      else process.env.CAT_CAFE_FIXTURE_PROFILE_ROOT = previous;
      await rm(root, { recursive: true, force: true });
    });
    await Promise.all([mkdir(workspace), mkdir(packageRoot)]);
    await writeFile(
      join(packageRoot, 'inspect.mjs'),
      [
        'import { readFileSync } from "node:fs";',
        'const input = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE, "utf8"));',
        'console.log(JSON.stringify({ profileHome: input.profileHome, saved: input.nativeSessionBinding?.cliSessionId, workspace: input.workspace }));',
      ].join('\n'),
    );
    const { signal } = t;
    const plan = agentAdapterLaunchPlanSchema.parse({
      ...node,
      carrier: 'acp',
      args: [],
      cwd: 'privateHome',
      executable: {
        source: 'packageNode',
        command: 'inspect.mjs',
        nativeInput: {
          command: basename(process.execPath),
          configuredProfile: {
            rootField: 'profile.root',
            rootEnvironment: 'CAT_CAFE_FIXTURE_PROFILE_ROOT',
            defaultRoot: '.cat-cafe/saved-fixture',
            nameField: 'profile.id',
            directory: 'acp',
          },
          resumeBinding: true,
        },
      },
    });
    const instance = { packageDigest: 'approved-fixture', lifecycleRevision: 1 };
    const transport = createAgentLaunchTransport({
      activation: signal,
      packageDigest: instance.packageDigest,
      packageRoot,
      plans: [plan],
      managedProfile: { scope: 'session', implementation: 'fixture/configured' },
      readAuthority: async () => ({ instance, lifetime: signal }),
      assertMember: () => {},
      async invoke(_action, params, requested, ports) {
        const hostSessionId = String(params.sessionId);
        const profile = await ports.prepare({ hostSessionId, instructions: 'Frozen owner L0' }, requested);
        assert.equal(profile.carrier, 'acp');
        const process = await ports.openProcess({ hostSessionId, planId: plan.id }, requested);
        t.after(() => process.terminate());
        const [stdout, [exit]] = await Promise.all([Array.fromAsync(process.stdout), Array.fromAsync(process.exit)]);
        assert.equal(exit?.code, 0);
        return JSON.parse(Buffer.concat(stdout).toString('utf8'));
      },
    });
    const accepted = await transport('openSession', { sessionId: 'saved' }, signal, {
      action: 'openSession',
      cwd: workspace,
      roleId: 'fixture-member',
      nativePreferences: {
        nativeSessionBinding: {
          v: 1,
          carrier: 'agy_acp',
          cliSessionId: 'native-saved',
          model: 'fixture-model',
          agentName: 'cat-cafe-fixture-member',
          profileHome: join(profileRoot, 'fixture-member', 'acp'),
          workspaceRoot: workspace,
          permissionMode: 'request-review',
          l0Hash: 'fixture',
        },
      },
    });
    assert.deepEqual(accepted, {
      profileHome: join(profileRoot, 'fixture-member', 'acp'),
      saved: 'native-saved',
      workspace,
    });
    process.env.CAT_CAFE_FIXTURE_PROFILE_ROOT = workspace;
    await assert.rejects(
      transport('openSession', { sessionId: 'escapes' }, signal, {
        action: 'openSession',
        cwd: workspace,
        roleId: 'fixture-member',
      }),
      /outside its admitted scope/,
    );
  },
);

test('declared positional prompts and optional flags expand from Host-owned inputs', () => {
  const plan = agentAdapterLaunchPlanSchema.parse({
    ...node,
    action: 'startTurn',
    args: [
      'command',
      '--agent',
      { input: 'role', prefix: 'member-', suffix: '-read-only' },
      { input: 'resumeSessionId', flag: '--resume' },
      { input: 'model', flag: '-m' },
      { input: 'messageImagePaths', flag: '--file' },
      '--',
      { input: 'prompt' },
    ],
  });
  const workspace = dirname(process.execPath);
  const image = join(workspace, 'example image.png');
  const inputs = { sessionId: 'session', workspace, role: 'fixture', prompt: '--flag-looking text\n猫' };
  assert.deepEqual(materializeAgentLaunchArguments(plan, inputs), [
    'command',
    '--agent',
    'member-fixture-read-only',
    '--',
    inputs.prompt,
  ]);
  assert.deepEqual(
    materializeAgentLaunchArguments(plan, {
      ...inputs,
      resumeSessionId: 'native',
      model: 'vendor/model',
      messageImagePaths: [image],
    }),
    [
      'command',
      '--agent',
      'member-fixture-read-only',
      '--resume',
      'native',
      '-m',
      'vendor/model',
      '--file',
      image,
      '--',
      inputs.prompt,
    ],
  );
  assert.throws(() => materializeAgentLaunchArguments(plan, { ...inputs, role: '../outside' }), /invalid/);
  assert.throws(() => materializeAgentLaunchArguments(plan, { ...inputs, model: '--other-flag' }), /invalid/);
  assert.throws(
    () => materializeAgentLaunchArguments(plan, { ...inputs, messageImagePaths: ['relative.png'] }),
    /invalid/,
  );
  assert.equal(agentAdapterLaunchPlanSchema.safeParse({ ...plan, args: [{ input: 'prompt' }] }).success, false);
  assert.equal(
    agentAdapterLaunchPlanSchema.safeParse({ ...plan, args: ['--', { input: 'prompt' }, '--after'] }).success,
    false,
  );
});

test('session.input is read-only, binds workspace and executable, and rejects a symlink escape', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-input-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  const activation = new AbortController().signal;
  const scope = {
    plans: [node],
    action: node.action,
    workspace,
    sessionId: 'session',
    model: 'model',
    activation,
    assertCurrent: async () => {},
  };
  const old = process.env.PATH;
  process.env.PATH = [dirname(process.execPath), old].join(delimiter);
  t.after(() => {
    process.env.PATH = old;
  });
  const snapshot = await captureAgentLaunchInput(node, scope);
  await assert.rejects(
    captureAgentLaunchInput({ ...node, requiresNativeProfile: true }, scope),
    /scoped native profile/,
  );
  assert.equal(snapshot.workspace, workspace);
  assert.equal(snapshot.args.at(-1), 'model');
  assert.notEqual(
    (await captureAgentLaunchInput(node, { ...scope, model: 'updated' })).fingerprint,
    snapshot.fingerprint,
  );
  await rename(workspace, join(root, 'former-workspace'));
  await symlink(outside, workspace, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(captureAgentLaunchInput(node, scope), /workspace is outside/);
  await writeFile(join(outside, 'hook.mjs'), '');
  await assert.rejects(readAgentAssetPaths([{ id: 'hook', path: 'workspace/hook.mjs' }], root), /declared source/);
  await assert.rejects(readAgentAssetPaths([{ id: 'hook', path: 'hook.mjs' }], workspace), /declared package/);
});

test('native profiles normalize the data root and reject linked profile directories', async (t) => {
  const root = await createAgentLaunchHome();
  const alias = join(dirname(root), `agent-data-alias-${randomUUID()}`);
  const previous = process.env.CAT_CAFE_DATA_DIR;
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  process.env.CAT_CAFE_DATA_DIR = alias;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
    await Promise.all([rm(alias, { recursive: true, force: true }), rm(root, { recursive: true, force: true })]);
  });

  const profile = await openAgentNativeProfile(['profile-alias-fixture'], { directory: 'profiles' });
  assert.equal(dirname(dirname(profile)), root);
  const linked = join(root, 'linked-profiles');
  await symlink(dirname(profile), linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(openAgentNativeProfile(['linked-profile-fixture'], { directory: 'linked-profiles' }), /linked/);
});

test('Windows shim and batch input checks', { skip: process.platform !== 'win32' }, async (t) => {
  const bin = await realpath(await mkdtemp(join(tmpdir(), 'adapter shims ')));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const previous = process.env.PATH;
  process.env.PATH = [bin, dirname(process.execPath), previous].join(delimiter);
  t.after(() => {
    process.env.PATH = previous;
  });
  const previousExtensions = process.env.PATHEXT;
  process.env.PATHEXT = '.EXE';
  t.after(() => {
    if (previousExtensions === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = previousExtensions;
  });
  const script = join(bin, 'node_modules', 'example', 'cli.mjs');
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, '');
  const npmShim = '& "$basedir/node$exe" "$basedir/node_modules/example/cli.mjs" $args';
  await writeFile(join(bin, 'fixture-batch.bat'), '@node "%~dp0node_modules\\example\\cli.mjs" %*');
  await writeFile(join(bin, 'fixture-ps'), '#!/bin/sh');
  await writeFile(join(bin, 'fixture-ps.ps1'), npmShim);
  await writeFile(join(bin, 'fixture-pair.ps1'), npmShim);
  await writeFile(join(bin, 'fixture-pair.cmd'), '@node "%dp0%\\node_modules\\example\\cli.mjs" %*');
  for (const command of ['fixture-batch', 'fixture-ps', 'fixture-pair']) {
    const selected = await verifyPlanExecutable({ source: 'path', command });
    assert.equal(selected?.script?.path, script, command);
    assert.equal(selected?.executable.path, await realpath(process.execPath));
    if (command === 'fixture-pair') assert.match(selected.declared.path, /\.cmd$/i);
  }
  // The installer selects its active entry at run time. Only a package helper may receive the file as data.
  const batch = join(bin, 'fixture-versioned.cmd');
  await writeFile(batch, '@set /p "ENTRY="<"%~dp0active.txt"\r\n@node "%~dp0%ENTRY%" %*\r\n');
  const target = { source: 'path' as const, command: 'fixture-versioned' };
  await assert.rejects(verifyPlanExecutable(target), /direct executable/);
  const helper = await verifyPlanExecutable(target, undefined, undefined, 'nativeInput');
  assert.equal(helper?.declared.path, batch);
  assert.equal(helper?.executable.path, batch);
  assert.equal(helper?.script, undefined);
  await assert.rejects(verifyPlanExecutable(target), /direct executable/);
  const bare = join(bin, 'empty-entry.cmd');
  await writeFile(bare, '@node %*');
  await assert.rejects(verifyPlanExecutable(target, undefined, bare, 'nativeInput'), /direct executable/);
  const unknown = join(bin, 'other.ps1');
  await writeFile(unknown, 'Write-Output "not a launcher"');
  await assert.rejects(verifyPlanExecutable({ source: 'path', command: 'other' }, undefined, unknown));
  await assert.rejects(verifyPlanExecutable({ source: 'path', command: 'other' }, undefined, unknown, 'nativeInput'));
});

test('Windows CLI-only discovery and turns use the same flags', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'adapter launch flags ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.PATH;
  process.env.PATH = [root, dirname(process.execPath), previous].join(delimiter);
  t.after(() => {
    process.env.PATH = previous;
  });
  const script = join(root, 'client.mjs');
  await writeFile(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  await writeFile(join(root, 'helper.mjs'), '');
  for (const extension of ['cmd', 'bat']) {
    const command = `fixture-cli-${extension}`;
    const wrapper = join(root, `${command}.${extension}`);
    await writeFile(join(root, command), '#!/bin/sh\nexit 1\n');
    const entry = extension === 'cmd' ? '@node "%~dp0client.mjs"' : '@pushd "%~dp0" && node client.mjs';
    await writeFile(wrapper, `${entry} --launcher-mode "two words" %*`);
    const flags = ['--launcher-mode', 'two words'];
    const helper = { source: 'packageNode', command: 'helper.mjs', nativeInput: { command } };
    for (const args of [['--version'], ['--help'], ['models', '-v']]) {
      const output = await captureDeclaredReadonlyOutput({ command: wrapper, args }, AbortSignal.timeout(15_000));
      assert.deepEqual(JSON.parse(output), [...flags, ...args]);
    }
    const plan = agentAdapterLaunchPlanSchema.parse({
      ...node,
      action: 'catalog',
      cwd: 'privateHome',
      args: [],
      executable: helper,
    });
    const catalog = await resolveDeclaredReadonlyLaunch(plan, undefined, root);
    assert.deepEqual(catalog?.helper?.args, [script, ...flags]);
    const turn = agentAdapterLaunchPlanSchema.parse({ ...plan, action: 'startTurn' });
    const scope = {
      plans: [turn],
      action: turn.action,
      workspace: root,
      packageRoot: root,
      sessionId: 'local',
      activation: new AbortController().signal,
      assertCurrent: async () => {},
    };
    const frozen = await captureAgentLaunchInput(turn, scope);
    assert.deepEqual(frozen.helperCommand?.args, catalog?.helper?.args);
    assert.equal(frozen.helperCommand?.script?.path, script);
    const direct = await captureAgentLaunchInput(
      { ...turn, executable: { source: 'path', command }, args: ['--print'] },
      scope,
    );
    assert.equal(direct.script, script);
    assert.deepEqual(direct.args, [...flags, '--print']);
    await writeFile(wrapper, `${entry} --new-flag %*`);
    const refreshed = await captureAgentLaunchInput(turn, scope);
    assert.deepEqual(refreshed.helperCommand?.args, [script, '--new-flag']);
    assert.notEqual(refreshed.fingerprint, frozen.fingerprint);
  }
});

test('external PATH executables pin through an administrator symlink while package scripts stay symlink-strict', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-symlink-executable-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Homebrew layout: the `bin` entry is a link into a versioned Cellar directory.
  // Simulated with a directory link so no elevated file-symlink privilege is required on Windows.
  const cellar = join(root, 'Cellar', 'fixture-cli', '1.0', 'bin');
  await mkdir(cellar, { recursive: true });
  const name = process.platform === 'win32' ? 'fixture-cli.exe' : 'fixture-cli';
  await writeFile(join(cellar, name), '');
  const linkedBin = join(root, 'linked-bin');
  await symlink(join(root, 'Cellar'), linkedBin, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedEntry = join(linkedBin, 'fixture-cli', '1.0', 'bin', name);
  const physicalEntry = join(cellar, name);
  const verified = await verifyPlanExecutable({ source: 'path', command: 'unused' }, undefined, linkedEntry);
  assert.equal(verified?.declared.path, physicalEntry);
  assert.equal(verified?.executable.path, physicalEntry);
  // An ancestor link in a PATH entry is legitimate, but a missing or non-file target is still refused.
  await assert.rejects(
    verifyPlanExecutable({ source: 'path', command: 'unused' }, undefined, join(linkedBin, 'missing-target')),
    undefined,
  );
  // Package-internal scripts must never escape their admission boundary through a link.
  const packageRoot = join(root, 'package');
  const outsideScripts = join(root, 'outside-scripts');
  await Promise.all([mkdir(packageRoot), mkdir(outsideScripts)]);
  await writeFile(join(outsideScripts, 'helper.mjs'), '');
  const linkedInside = join(packageRoot, 'linked-scripts');
  await symlink(outsideScripts, linkedInside, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(packageRoot, 'plain.mjs'), '');
  const accepted = await verifyPlanExecutable({ source: 'packageNode', command: 'plain.mjs' }, packageRoot);
  assert.equal(accepted?.declared.path, join(packageRoot, 'plain.mjs'));
  assert.equal(accepted?.executable.path, await realpath(process.execPath));
  await assert.rejects(
    verifyPlanExecutable({ source: 'packageNode', command: 'linked-scripts/helper.mjs' }, packageRoot),
    /declared source/,
  );
});

test('the registered ACP helper command stays symlink-strict inside a package-sourced plan', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-registered-acp-strict-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'package');
  const workspace = join(root, 'workspace');
  const cliHome = join(root, 'cli-home');
  await Promise.all([mkdir(packageRoot), mkdir(workspace), mkdir(cliHome)]);
  await writeFile(join(packageRoot, 'helper.mjs'), '');
  const physicalCommand = join(cliHome, 'registered-acp');
  await writeFile(physicalCommand, '');
  const linkedHome = join(root, 'linked-cli-home');
  await symlink(cliHome, linkedHome, process.platform === 'win32' ? 'junction' : 'dir');
  const plan = agentAdapterLaunchPlanSchema.parse({
    ...node,
    executable: {
      source: 'packageNode',
      command: 'helper.mjs',
      nativeInput: { registeredAcp: { homeEnvironment: 'FIXTURE_HOME' } },
    },
    cwd: 'workspace',
  });
  const scope = {
    packageRoot,
    workspace,
    sessionId: 'registered-acp',
    model: 'fixture-model',
    activation: t.signal,
    assertCurrent: async () => {},
  };
  const accepted = await captureAgentLaunchInput(plan, {
    ...scope,
    registeredAcpLaunch: {
      command: physicalCommand,
      args: [],
      cwd: workspace,
      environment: { FIXTURE_HOME: cliHome },
    },
  });
  assert.equal(accepted.helperCommand?.executable.path, physicalCommand);
  await t.test('uses private helper storage when the verified native CWD is outside Host writes', async (t) => {
    const original = Object.getOwnPropertyDescriptor(process, 'permission');
    Object.defineProperty(process, 'permission', {
      configurable: true,
      value: { has: (scope: string, path: string) => scope !== 'fs.write' || path !== workspace },
    });
    t.after(() => {
      if (original) Object.defineProperty(process, 'permission', original);
      else Reflect.deleteProperty(process, 'permission');
    });
    const stop = new Error('helper input location verified');
    const launch = createAgentLaunchProcess({
      ...scope,
      action: plan.action,
      plans: [plan],
      registeredAcpLaunch: { command: physicalCommand, args: [], cwd: workspace },
      prepareHelperInput: async (_input, helperHome) => {
        assert.notEqual(dirname(helperHome), workspace);
        throw stop;
      },
    });
    await assert.rejects(launch({ hostSessionId: scope.sessionId, planId: plan.id }, t.signal), stop);
    assert.deepEqual(await readdir(workspace), []);
  });
  // The host resolves this CLI before handing it over; a link reaching this point is not admitted.
  await assert.rejects(
    captureAgentLaunchInput(plan, {
      ...scope,
      registeredAcpLaunch: {
        command: join(linkedHome, 'registered-acp'),
        args: [],
        cwd: workspace,
        environment: { FIXTURE_HOME: cliHome },
      },
    }),
    /declared source/,
  );
});

test('detection checks the package helper and only requires PATH for PATH-backed native inputs', async (t) => {
  const packageRoot = await realpath(await mkdtemp(join(tmpdir(), 'declared-launch-inspection-')));
  t.after(() => rm(packageRoot, { recursive: true, force: true }));
  const helper = 'fixture.mjs';
  const command = 'agent-launch-inspection-missing-command';
  const registeredPlan = agentAdapterLaunchPlanSchema.parse({
    ...node,
    executable: {
      source: 'packageNode',
      command: helper,
      nativeInput: { command, registeredAcp: { homeEnvironment: 'FIXTURE_HOME' } },
    },
  });
  const pathPlan = agentAdapterLaunchPlanSchema.parse({
    ...registeredPlan,
    executable: { source: 'packageNode', command: helper, nativeInput: { command } },
  });
  const signal = new AbortController().signal;
  const inspect = createAgentLaunchInspection([registeredPlan], packageRoot);
  assert.deepEqual(await inspect(signal), { status: 'unavailable', reason: 'native_executable_unavailable' });
  await writeFile(join(packageRoot, helper), '');
  assert.deepEqual(await inspect(signal), { status: 'ready' });
  assert.deepEqual(await createAgentLaunchInspection([pathPlan], packageRoot)(signal), { status: 'not-installed' });
});

test('an unknown catalog agent reports executable presence via its declared detect action', async (t) => {
  const previousPath = process.env.PATH;
  process.env.PATH = [dirname(process.execPath), previousPath].join(delimiter);
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const ref = { pluginId: 'catalog.input-fixture', contributionId: 'unlisted' };
  const activation = new AbortController();
  const instance = {
    pluginInstanceId: 'bound-fixture',
    pluginId: ref.pluginId,
    packageDigest: 'fixture-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    configReadiness: 'ready',
    installedAt: 0,
    updatedAt: 0,
    lifecycleRevision: 2,
  } as const;
  const packageRecord = {
    pluginId: instance.pluginId,
    packageDigest: instance.packageDigest,
    provenance: { kind: 'catalog', catalogId: ref.pluginId, packageName: 'input-fixture' },
    packageState: 'installed',
  } as const;
  let plan = node;
  const access = createAgentAdapterV2Access(
    {
      readCurrentAuthority: async () => ({ instance }),
      snapshot: async () => ({ schemaVersion: 1, packages: [], instances: [] }),
    },
    {
      agentAdapterV2: () =>
        agentAdapterDeclaration.parse({
          protocolVersion: 2,
          adapters: [
            {
              id: ref.contributionId,
              clientId: 'unlisted-fixture',
              carriers: ['cli'],
              operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
              launchPlan: [plan],
            },
          ],
        }),
      agentAdapterPackageRoot: () => undefined,
      operationActivationSignal: () => activation.signal,
      async invoke(_, action, _params, control) {
        assert.equal(action, 'unlisted.detect');
        assert.ok(control?.signal && control.nativeRuntime?.inspect);
        return control.nativeRuntime.inspect(control.signal);
      },
    },
  );
  const registry = new SessionImplementationRegistry();
  const fakeAdmission = { instance, packageRecord } as Parameters<typeof access.registerSession>[0];
  const register = () => {
    const unregister = access.registerSession(fakeAdmission, registry);
    assert.ok(unregister);
    t.after(unregister);
    return unregister;
  };
  const unregister = register();
  assert.deepEqual(await access.detect(ref), { status: 'ready' });
  unregister();
  plan = { ...plan, executable: { source: 'path', command: 's1-2-unlisted-fixture-does-not-exist' } };
  const unregisterMissing = register();
  assert.deepEqual(await access.detect(ref), { status: 'not-installed' });
  unregisterMissing();
  plan = { ...node, requiresNativeProfile: true };
  assert.equal(access.registerSession(fakeAdmission, registry), undefined);
  plan = { ...node, credentialEnv: ['FIXTURE_CREDENTIAL'] };
  assert.throws(() => register(), /declared private profile/);
});

test('an admitted action cannot launch a process after the plugin lifecycle revision changes', async () => {
  const lifetime = new AbortController().signal;
  const instance = { packageDigest: 'admitted', lifecycleRevision: 1 };
  const transport = createAgentLaunchTransport({
    activation: lifetime,
    packageDigest: instance.packageDigest,
    plans: [node],
    readAuthority: async () => ({ instance, lifetime }),
    assertMember: () => {},
    async invoke(_action, _params, signal, ports) {
      assert.ok(ports?.openProcess);
      instance.lifecycleRevision += 1;
      return ports.openProcess({ hostSessionId: 'session', planId: node.id, args: [] }, signal);
    },
  });
  await assert.rejects(
    transport('openSession', { sessionId: 'session' }, lifetime, { action: 'openSession', cwd: process.cwd() }),
    /activation changed/,
  );
});

test('a registered shipped plan admits ordinary native inputs and still rejects unsupported native settings', async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'registered-native-plan-')));
  const previousData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = workspace;
  const previousRoles = catRegistry.getAllConfigs();
  const catId = createCatId('planned-native-member-fixture');
  const ref = { pluginId: 'catalog.native-plan-fixture', contributionId: 'native' };
  catRegistry.register(catId, {
    ...previousRoles.opus,
    id: catId,
    clientId: 'anthropic',
    carrier: 'cli',
    agentProvider: `plugin:${ref.pluginId}/${ref.contributionId}`,
  });
  t.after(async () => {
    if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousData;
    catRegistry.reset();
    for (const [id, config] of Object.entries(previousRoles)) catRegistry.register(id, config);
    await rm(workspace, { recursive: true, force: true });
  });
  const instance = {
    pluginInstanceId: 'planned-native',
    pluginId: ref.pluginId,
    lifecycleState: 'installed',
    packageDigest: 'fixture-digest',
    activationState: 'enabled',
    runtimeState: 'healthy',
    configReadiness: 'ready',
    installedAt: 0,
    updatedAt: 0,
    lifecycleRevision: 1,
  } as const;
  const packageRecord = {
    pluginId: instance.pluginId,
    packageDigest: instance.packageDigest,
    provenance: { kind: 'catalog', catalogId: ref.pluginId, dependencyClosure: 'shipped' },
    packageState: 'installed',
  } as const;
  const signal = new AbortController().signal;
  let actions = 0;
  const access = createAgentAdapterV2Access(
    {
      readCurrentAuthority: async () => ({ instance }),
      snapshot: async () => ({ schemaVersion: 1, packages: [], instances: [] }),
    },
    {
      agentAdapterV2: () =>
        agentAdapterDeclaration.parse({
          protocolVersion: 2,
          adapters: [
            {
              id: ref.contributionId,
              clientId: 'anthropic',
              carriers: ['cli'],
              profileScope: 'member',
              operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
              launchPlan: [
                {
                  id: 'turn',
                  action: 'startTurn',
                  executable: { source: 'packageNode', command: 'agent.mjs', nativeInput: { command: 'claude' } },
                  args: [],
                  cwd: 'workspace',
                  transport: 'stdio',
                },
              ],
            },
          ],
        }),
      operationActivationSignal: () => signal,
      agentAdapterPackageRoot: () => workspace,
      async invoke(_, action) {
        if (action.endsWith('.describe')) return { title: 'Planned fixture' };
        assert.ok(action.endsWith('.openSession'));
        actions++;
        return { ok: true, binding: { state: 'pending_first_input' } };
      },
    },
  );
  const registry = new SessionImplementationRegistry();
  const stop = access.registerSession(
    { instance, packageRecord } as Parameters<typeof access.registerSession>[0],
    registry,
  );
  assert.ok(stop);
  t.after(stop);
  const provider = registry.resolve(ref, { catId });
  assert.ok(provider);
  const open = {
    sessionId: 'fixture',
    cwd: workspace,
    instructions: 'fixture identity',
    model: 'claude-sonnet',
    hostOptions: {
      workingDirectory: workspace,
      executionAccountProjectRoot: workspace,
      executionPreferences: {
        clientId: 'anthropic',
        carrier: 'cli',
        configurationSource: 'native_tool',
        model: 'claude-sonnet',
        nativeAuthentication: true,
      },
    },
  } as const;
  assert.equal((await provider.openSession(open, signal)).ok, true);
  await assert.rejects(
    provider.openSession(
      {
        ...open,
        sessionId: 'restricted',
        hostOptions: { ...open.hostOptions, cliConfigArgs: ['--unsupported'] },
      },
      signal,
    ),
    /原生启动/,
  );
  await assert.rejects(
    provider.openSession(
      {
        ...open,
        sessionId: 'retired-policy',
        hostOptions: {
          ...open.hostOptions,
          toolExecutionPolicy: { mode: 'plugin_native', pluginInstanceId: 'fixture', contributionId: 'legacy' },
        },
      },
      signal,
    ),
    /工具策略/,
  );
  const controller = new AbortController();
  let recorded: unknown;
  await assert.rejects(
    provider.startTurn(
      'fixture',
      {
        invocation: { invocationId: 'fixture-turn', callbackEnv: {}, mcpServers: [] },
        prompt: { kind: 'frozen', text: 'fixture message' },
        hostOptions: {
          ...open.hostOptions,
          async beforeProviderLaunch(prepared) {
            recorded = prepared.message.body;
            controller.abort(new Error('fixture launch revoked'));
            return { requestGenerationId: 'fixture-request', generationOrdinal: 1, sessionId: 'fixture' };
          },
        },
      },
      controller.signal,
    ),
    /fixture launch revoked/,
  );
  assert.equal(recorded, 'fixture message');
  assert.equal(actions, 1);
});

test(
  'an existing profile is disclosed only to the owned process and streaming input waits for the prepared record',
  { timeout: 90_000 },
  async (t) => {
    const data = await createAgentLaunchHome();
    const profile = await createAgentLaunchHome(data);
    const workspace = await createAgentLaunchHome(data);
    const packageRoot = await createAgentLaunchHome(data);
    const dataBefore = process.env.CAT_CAFE_DATA_DIR;
    const pathBefore = process.env.PATH;
    const profileBefore = process.env.FIXTURE_ORIGINAL_PROFILE;
    process.env.CAT_CAFE_DATA_DIR = data;
    process.env.FIXTURE_ORIGINAL_PROFILE = profile;
    process.env.PATH = [dirname(process.execPath), pathBefore].filter(Boolean).join(delimiter);
    t.after(async () => {
      if (profileBefore === undefined) delete process.env.FIXTURE_ORIGINAL_PROFILE;
      else process.env.FIXTURE_ORIGINAL_PROFILE = profileBefore;
      if (dataBefore === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = dataBefore;
      if (pathBefore === undefined) delete process.env.PATH;
      else process.env.PATH = pathBefore;
      await rm(data, { recursive: true, force: true });
    });
    await writeFile(join(profile, 'login.json'), '{"fixture":true}', { mode: 0o600 });
    await writeFile(
      join(packageRoot, 'agent.mjs'),
      `
    import { readFileSync } from 'node:fs';
    const metadata = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
    const bytes = Buffer.concat(await Array.fromAsync(process.stdin));
    process.stdout.write(JSON.stringify({ profile: metadata.existingProfile, input: bytes.toString() }));
  `,
    );
    const plan = agentAdapterLaunchPlanSchema.parse({
      id: 'scope',
      action: 'startTurn',
      executable: {
        source: 'packageNode',
        command: 'agent.mjs',
        nativeInput: {
          command: basename(process.execPath),
          recordPreparedInput: true,
          existingProfile: {
            homeEnvironment: 'FIXTURE_ORIGINAL_PROFILE',
            homeDirectory: '.fixture',
            profileFiles: ['login.json'],
            userFiles: [],
            workspaceConfigDirectory: '.fixture',
            workspaceFiles: ['settings.json'],
            stateDirectory: 'ownership',
            allowLocalReader: true,
          },
        },
      },
      args: [],
      cwd: 'workspace',
      transport: 'stdio',
    });
    const lifetime = new AbortController().signal;
    const instance = { packageDigest: 'admitted', lifecycleRevision: 1 };
    const verdict = await inspectAgentExistingProfile({
      profile,
      profileFiles: [join(profile, 'login.json')],
      cwd: workspace,
      workspaceConfigDirectory: '.fixture',
      workspaceFiles: ['settings.json'],
      allowLocalReader: true,
    });
    const admitsExisting = ['user', 'user_locked', 'user,project,local'].includes(verdict);
    assert.equal(plan.executable.source, 'packageNode');
    const freshPlan = {
      ...plan,
      id: 'fresh-stream',
      executable: {
        ...plan.executable,
        nativeInput: { command: basename(process.execPath), recordPreparedInput: true as const },
      },
    };
    const transport = createAgentLaunchTransport({
      activation: lifetime,
      packageDigest: instance.packageDigest,
      packageRoot,
      plans: [plan, freshPlan],
      managedProfile: { scope: 'session', implementation: 'fixture/existing-profile' },
      readAuthority: async () => ({ instance, lifetime }),
      assertMember: () => {},
      async invoke(_action, params, signal, ports) {
        assert.ok(ports?.openProcess && ports.recordPreparedInput);
        const planId = params.planId === freshPlan.id ? freshPlan.id : plan.id;
        const child = await ports.openProcess({ hostSessionId: 'session', planId }, signal);
        t.after(() => child.terminate());
        await assert.rejects(child.write(Buffer.from('unchecked')), /not recorded/);
        await ports.recordPreparedInput({ nativeInstructions: 'owned instructions' }, signal);
        await child.write(Buffer.from('approved streaming input'));
        await child.endInput();
        const [bytes, exit] = await Promise.all([Array.fromAsync(child.stdout), Array.fromAsync(child.exit)]);
        assert.equal(exit[0]?.code, 0);
        const result = JSON.parse(Buffer.concat(bytes).toString());
        if (planId === plan.id) {
          assert.equal(result.profile.path, profile);
          assert.equal(result.profile.owner, 'operator');
          assert.equal(result.profile.thread, 'fixture-thread');
          assert.equal(result.profile.ownership, join(data, 'ownership'));
        } else assert.equal(result.profile, undefined);
        assert.equal(result.input, 'approved streaming input');
      },
    });
    const context = {
      action: 'startTurn' as const,
      cwd: workspace,
      invocationId: 'invocation',
      roleId: 'owner',
      profileProjectRoot: workspace,
      profileOwner: { userId: 'operator', threadId: 'fixture-thread' },
      async recordPreparedWorkerTurn(instructions: string) {
        assert.equal(instructions, 'owned instructions');
      },
    };
    if (admitsExisting) {
      await transport('startTurn', { sessionId: 'session' }, lifetime, context);
    } else {
      await assert.rejects(
        transport('startTurn', { sessionId: 'session' }, lifetime, context),
        /Agent existing profile inspection rejected launch/,
      );
      t.diagnostic(`Existing-profile inspection rejected the fixture (${verdict})`);
      await transport('startTurn', { sessionId: 'session', planId: freshPlan.id }, lifetime, context);
    }
  },
);

test('a declared direct process starts in a private HOME and retires before exit is observable', async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'launch-process-test-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = [dirname(process.execPath), oldPath].join(delimiter);
  process.env.S1_2_UNRELATED_SECRET = 'not a launch credential';
  t.after(() => {
    process.env.PATH = oldPath;
    delete process.env.S1_2_UNRELATED_SECRET;
  });
  const activation = new AbortController();
  const open = createAgentLaunchProcess({
    plans: [node],
    action: 'openSession',
    workspace,
    sessionId: 'session',
    model: 'fixture-model',
    activation: activation.signal,
    assertCurrent: async () => {},
  });
  const request = { hostSessionId: 'session', planId: node.id, args: [] };
  await assert.rejects(open({ ...request, hostSessionId: 'different' }, activation.signal), /admitted action/);
  await assert.rejects(open({ ...request, planId: 'different' }, activation.signal), /admitted action/);
  const child = await open(request, activation.signal);
  t.after(() => child.terminate());
  await assert.rejects(open(request, activation.signal), /admitted action/);
  const read = async (stream: AsyncIterable<Uint8Array>) => {
    const seen: Uint8Array[] = [];
    for await (const chunk of stream) seen.push(chunk);
    return Buffer.concat(seen).toString('utf8');
  };
  const [stdout, stderr, exit] = await Promise.all([
    read(child.stdout),
    read(child.stderr),
    child.exit[Symbol.asyncIterator]().next(),
  ]);
  assert.match(stderr, /\[TOKEN_REDACTED\]/);
  assert.doesNotMatch(stderr, /fixture-private-value/);
  assert.deepEqual(exit.value, { code: 0, signal: null });
  const result = JSON.parse(stdout);
  assert.equal(result.cwd, workspace);
  assert.equal(result.model, 'fixture-model');
  assert.equal(result.secret, undefined);
  assert.notEqual(result.home, workspace);
  assert.notEqual(result.home, process.env.HOME);
  await assert.rejects(realpath(result.home), { code: 'ENOENT' });
});

test(
  'deactivation retires a declared child that uses only a disposable launch home',
  { timeout: 30_000 },
  async (t) => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'launch-deactivation-')));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const previousPath = process.env.PATH;
    process.env.PATH = [dirname(process.execPath), previousPath].join(delimiter);
    t.after(() => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    });
    const plan = agentAdapterLaunchPlanSchema.parse({
      ...node,
      args: ['-e', 'console.log(process.env.HOME); setInterval(() => {}, 1000);'],
    });
    const owner = new AbortController();
    const lifetime = owner.signal;
    const instance = { packageDigest: 'admitted', lifecycleRevision: 1 };
    let child;
    const transport = createAgentLaunchTransport({
      activation: lifetime,
      packageDigest: instance.packageDigest,
      plans: [plan],
      readAuthority: async () => ({ instance, lifetime }),
      assertMember: () => {},
      async invoke(_action, _params, signal, ports) {
        child = await ports?.openProcess?.({ hostSessionId: 'session', planId: plan.id }, signal);
      },
    });
    await transport('openSession', { sessionId: 'session' }, lifetime, { action: 'openSession', cwd: workspace });
    assert.ok(child);
    t.after(() => child.terminate());
    const output = child.stdout[Symbol.asyncIterator]();
    const first = await output.next();
    assert.ok(first.value);
    const launchHome = Buffer.from(first.value).toString().trim();
    assert.equal(await realpath(launchHome), launchHome);
    owner.abort();
    const exit = await child.exit[Symbol.asyncIterator]().next();
    assert.ok(exit.value);
    await assert.rejects(realpath(launchHome), { code: 'ENOENT' });
  },
);

test(
  'a frozen input process uses admitted credentials and reopens its private profile across sessions',
  { timeout: 45_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-managed-profile-')));
    const previousPath = process.env.PATH;
    const previousData = process.env.CAT_CAFE_DATA_DIR;
    process.env.PATH = [dirname(process.execPath), previousPath].join(delimiter);
    process.env.CAT_CAFE_DATA_DIR = root;
    t.after(async () => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousData;
      await rm(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'workspace');
    const packageRoot = join(root, 'package');
    await Promise.all([mkdir(workspace), mkdir(packageRoot)]);
    const hookPath = join(packageRoot, 'hook.mjs');
    await writeFile(hookPath, '');
    await writeFile(join(root, 'build-instructions.md'), 'bound workspace instructions');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJVcAAAAASUVORK5CYII=';
    await writeFile(join(root, 'fixture.png'), Buffer.from(png, 'base64'));
    await writeFile(
      join(packageRoot, 'agent.mjs'),
      [
        'import { createHash } from "node:crypto";',
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const launch = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE, "utf8"));',
        'process.stdin.once("data", input => {',
        '  const hash = createHash("sha256").update(process.argv[3]).digest("hex").slice(0, 16);',
        '  const credential = process.env.FIXTURE_CREDENTIAL;',
        '  process.stdout.write(input);',
        '  process.stdout.write(credential.slice(0, 5));',
        '  setTimeout(() => process.stdout.write(credential.slice(5) + "\\n"), 30);',
        '  console.error(credential);',
        '  const pass = process.env.FIXTURE_UNUSED === undefined && process.env.FIXTURE_MODE === "planned"',
        '    && process.cwd() === join(process.env.HOME, "child", hash)',
        '    && process.argv[2] === "--profile=" + join(process.env.HOME, "settings")',
        '    && launch.prompt === JSON.parse(input).text && launch.workspace === process.argv[3]',
        '    && launch.command === process.execPath && launch.args.length === 0 && launch.role === "member"',
        '    && Object.keys(launch.mcpConfiguration.mcpServers).length === 0',
        '    && launch.workspaceInstructions === "bound workspace instructions"',
        '    && launch.messageImagePaths[0] === join(launch.runHome, "0.png")',
        '    && readFileSync(launch.messageImagePaths[0]).toString("base64") === ' + JSON.stringify(png),
        '    && !JSON.stringify(launch).includes("fixture-callback-only")',
        '    && JSON.parse(readFileSync(launch.credentialFile, "utf8")).callbackToken === "fixture-callback-only";',
        '  process.exitCode = pass ? 0 : 1;',
        '  process.stdin.destroy();',
        '});',
      ].join('\n'),
    );
    const plan = agentAdapterLaunchPlanSchema.parse({
      ...node,
      action: 'startTurn',
      executable: {
        source: 'packageNode',
        command: 'agent.mjs',
        nativeInput: {
          command: basename(process.execPath),
          mcpConfiguration: true,
          recordPreparedInput: true,
          messageImages: true,
          workspaceInstructions: 'build-instructions.md',
          runDirectory: '.launches',
          profileLease: {
            runMarker: { prefix: '--profile=', path: 'settings' },
            orphanCredentialDirectory: 'legacy-auth',
          },
        },
      },
      requiresNativeProfile: true,
      cwd: 'privateHome',
      privateCwd: { directory: 'child', suffix: 'workspaceHash' },
      env: { FIXTURE_MODE: 'planned' },
      args: [{ input: 'privateHome', path: 'settings', prefix: '--profile=' }, { input: 'workspace' }],
      credentialEnv: ['FIXTURE_CREDENTIAL'],
      frozenStdin: { input: 'prompt', jsonLine: '{"text":{{input}}}' },
    });
    const lifetime = new AbortController().signal;
    const instance = { packageDigest: 'admitted', lifecycleRevision: 1 };
    const homes: string[] = [];
    let bindConversation: ((id: string) => Promise<void>) | undefined;
    const transport = createAgentLaunchTransport({
      activation: lifetime,
      packageDigest: instance.packageDigest,
      packageRoot,
      plans: [plan],
      nativeAssets: [{ id: 'effect-hook', path: 'hook.mjs' }],
      fileResources: [{ id: 'instructions', root: 'profile', access: 'stage', path: 'agents/cat-{{role}}/agent.md' }],
      managedProfile: {
        scope: 'session',
        implementation: 'fixture/integration',
        instanceId: 'installation',
        legacy: {
          directory: 'existing-agent-data',
          profileDirectory: 'profiles',
          key: [
            'instance',
            'role',
            'project',
            'workspace',
            'operator',
            'thread',
            'accountRevision',
            'credentialVersion',
          ],
          unidentifiedAccount: 'native',
        },
      },
      readAuthority: async () => ({ instance, lifetime }),
      assertMember: () => {},
      async invoke(action, params, signal, ports) {
        if (action !== 'startTurn') return;
        const sessionId = String(params.sessionId);
        const prepared = await ports?.prepare?.({ hostSessionId: sessionId }, signal);
        assert.ok(prepared?.profileHome);
        homes.push(prepared.profileHome);
        assert.ok(ports?.stageProfileFile);
        await ports.stageProfileFile({ resourceId: 'instructions', text: 'Bound role instructions' }, signal);
        assert.equal(
          await readFile(join(prepared.profileHome, 'agents', 'cat-member', 'agent.md'), 'utf8'),
          'Bound role instructions',
        );
        assert.deepEqual(Object.keys(prepared).sort(), [
          'cwd',
          'model',
          'nativeAssets',
          'nativeSessionId',
          'profileHome',
          'readOnly',
          'roleId',
        ]);
        assert.deepEqual(prepared.nativeAssets, { 'effect-hook': hookPath });
        const child = await ports?.openProcess?.({ hostSessionId: sessionId, planId: plan.id }, signal);
        assert.ok(child?.writeFrozenInput);
        assert.ok(bindConversation);
        await bindConversation('fixture-conversation');
        t.after(() => child.terminate());
        await assert.rejects(child.write(Buffer.from('unchecked')), /only its frozen input/);
        await assert.rejects(child.writeFrozenInput(), /prepared native input is not recorded/);
        assert.ok(ports?.recordPreparedInput);
        await ports.recordPreparedInput(
          {
            nativeInstructions: 'exact native instructions',
            appendInstructions: 'route instructions',
            declaredServerNames: [],
            promptSuffix: '\n\nauthorized suffix',
          },
          signal,
        );
        await assert.rejects(
          ports.recordPreparedInput({ nativeInstructions: 'another draft' }, signal),
          /outside its admitted recording action/,
        );
        await child.writeFrozenInput();
        await assert.rejects(child.writeFrozenInput(), /already been consumed/);
        const chunks = async (stream: AsyncIterable<Uint8Array>) => {
          const bytes = await Array.fromAsync(stream);
          return Buffer.concat(bytes).toString('utf8');
        };
        const [stdout, stderr, exit] = await Promise.all([
          chunks(child.stdout),
          chunks(child.stderr),
          child.exit[Symbol.asyncIterator]().next(),
        ]);
        assert.ok(stdout, `Provider returned no fixture output: ${stderr || JSON.stringify(exit.value)}`);
        const [input, masked] = stdout.trimEnd().split('\n');
        assert.deepEqual(JSON.parse(input), { text: 'quoted "input"\n猫' });
        assert.equal(masked, '[TOKEN_REDACTED]');
        assert.equal(stderr.trim(), '[TOKEN_REDACTED]');
        assert.deepEqual(exit.value, { code: 0, signal: null });
      },
    });
    const context = {
      action: 'startTurn',
      cwd: workspace,
      invocationId: 'one',
      roleId: 'member',
      profileProjectRoot: root,
      profileOwner: { userId: 'owner', threadId: 'thread' },
      hasNonTextContent: true,
      nativeLaunch: projectNativeLaunch(
        'member',
        {
          contentBlocks: [{ type: 'image', url: '/uploads/fixture.png' }],
          uploadDir: root,
        },
        false,
        true,
      ),
      onNativeBound(listener: (id: string) => Promise<void>) {
        bindConversation = listener;
      },
      accountEnv: { FIXTURE_CREDENTIAL: 'exact-fixture-secret', FIXTURE_UNUSED: 'unused' },
      nativeMcp: {
        callbackEnv: {
          CAT_CAFE_THREAD_ID: 'thread',
          CAT_CAFE_CAT_ID: 'member',
          CAT_CAFE_INVOCATION_ID: 'one',
          CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback-only',
        },
        frozenNativeMcpConfig: {
          servers: {},
          source: 'fallback',
          pluginMcpServerNames: [],
          catCafeMcpServerNames: [],
        },
      },
      async recordPreparedWorkerTurn(instructions: string, facts: unknown) {
        assert.equal(instructions, 'exact native instructions');
        assert.deepEqual(facts, {
          appendInstructions: 'route instructions',
          declaredServerNames: [],
          promptSuffix: '\n\nauthorized suffix',
        });
      },
    } as const;
    await assert.rejects(
      transport('startTurn', { sessionId: 'first', prompt: 'unused' }, lifetime, {
        ...context,
        toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
      }),
      /no admitted plan/,
    );
    for (const sessionId of ['first', 'second']) {
      await transport('startTurn', { sessionId, prompt: 'quoted "input"\n猫' }, lifetime, context);
      await transport('release', { sessionId }, lifetime);
      assert.deepEqual(await readdir(join(homes.at(-1)!, '.launches')), []);
      bindConversation = undefined;
    }
    assert.equal(homes.length, 2);
    assert.equal(homes[0], homes[1]);
    const expected = createHash('sha256')
      .update(JSON.stringify(['installation', 'member', root, workspace, 'owner', 'thread', 'native', 'native']))
      .digest('hex');
    assert.equal(homes[0], join(root, 'existing-agent-data', expected, 'profiles', 'member'));
    assert.equal(await realpath(homes[0]), homes[0]);
  },
);

test(
  'a signed helper admits declared control frames and sends only the frozen prompt bytes',
  { timeout: 35_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-frozen-control-')));
    const savedPath = process.env.PATH;
    process.env.PATH = [dirname(process.execPath), savedPath].filter(Boolean).join(delimiter);
    t.after(async () => {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      join(root, 'helper.mjs'),
      [
        'import { createInterface } from "node:readline";',
        'if (process.env.FIXTURE_KEY !== "canonical-key" || process.env.FIXTURE_ENDPOINT !== "http://127.0.0.1:9007/fixture" || process.env.FIXTURE_BEARER !== "selected-bearer") throw new Error("wrong account slots");',
        'for await (const line of createInterface(process.stdin)) console.log(line);',
      ].join('\n'),
    );
    const plan = agentAdapterLaunchPlanSchema.parse({
      ...node,
      action: 'startTurn',
      executable: {
        source: 'packageNode',
        command: 'helper.mjs',
        nativeInput: {
          command: basename(process.execPath),
          accountSlots: { apiKey: 'FIXTURE_KEY', endpoint: 'FIXTURE_ENDPOINT' },
        },
      },
      args: [],
      credentialEnv: ['FIXTURE_KEY', 'FIXTURE_ENDPOINT', 'FIXTURE_BEARER'],
      frozenStdin: { input: 'prompt', jsonLine: '{"prompt":{{input}}}', controlMethods: ['readConfiguration'] },
    });
    const open = createAgentLaunchProcess({
      plans: [plan],
      action: 'startTurn',
      packageRoot: root,
      workspace: root,
      sessionId: 'session',
      prompt: 'admitted',
      accountSlots: { apiKey: 'canonical-key', endpoint: 'https://canonical.invalid' },
      accountEnv: {
        FIXTURE_KEY: 'unselected-key',
        FIXTURE_ENDPOINT: 'http://127.0.0.1:9007/fixture',
        FIXTURE_BEARER: 'selected-bearer',
      },
      activation: t.signal,
      assertCurrent: async () => {},
      prepareHelperInput: async () => ({ metadata: {} }),
    });
    const child = await open({ hostSessionId: 'session', planId: plan.id }, t.signal);
    t.after(() => child.terminate());
    const stdout = Array.fromAsync(child.stdout);
    const write = (value: unknown) => child.write(Buffer.from(JSON.stringify(value) + '\n'));
    await assert.rejects(write({ id: 1, method: 'input' }), /control method is unavailable/);
    await write({ id: 2, method: 'readConfiguration', prompt: 'different' });
    await child.writeFrozenInput!();
    await child.endInput();
    assert.deepEqual((await Array.fromAsync(child.exit))[0], { code: 0, signal: null });
    assert.deepEqual(
      Buffer.concat(await stdout)
        .toString()
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line)),
      [{ id: 2, method: 'readConfiguration' }, { prompt: 'admitted' }],
    );
  },
);

test('a declared catalog runs one neutral helper without a provider Job', { timeout: 45_000 }, async (t) => {
  const root = await createAgentLaunchHome();
  t.after(() => rm(root, { recursive: true, force: true }));
  const previousModel = process.env.FIXTURE_MODEL;
  process.env.FIXTURE_MODEL = 'admitted-model';
  t.after(() => {
    if (previousModel === undefined) delete process.env.FIXTURE_MODEL;
    else process.env.FIXTURE_MODEL = previousModel;
  });
  await writeFile(
    join(root, 'catalog.mjs'),
    [
      'import {readFileSync} from "node:fs";',
      'const input = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE));',
      'console.log(JSON.stringify({ model:input.model, defaultModel:input.environmentDefaults.FIXTURE_MODEL, workspace:input.workspace, command:input.command, cwd:process.cwd() }));',
    ].join('\n'),
  );
  const plan = agentAdapterLaunchPlanSchema.parse({
    id: 'fixture-catalog',
    action: 'catalog',
    cwd: 'privateHome',
    transport: 'stdio',
    args: [],
    executable: {
      source: 'packageNode',
      command: 'catalog.mjs',
      nativeInput: { command: 'fixture-command', catalogEnvironment: ['FIXTURE_MODEL'] },
    },
  });
  await declaredDiscoveryProcess({
    action: 'catalog',
    plans: [plan],
    packageRoot: root,
    cwd: root,
    command: process.execPath,
    model: 'selected',
    signal: t.signal,
    lifetime: t.signal,
    async assertCurrent() {},
    async run({ requestId, planId }, { openProcess }) {
      assert.ok(openProcess);
      const child = await openProcess({ hostSessionId: requestId, planId }, t.signal);
      const stdout = Array.fromAsync(child.stdout);
      await assert.rejects(openProcess({ hostSessionId: requestId, planId }, t.signal), /already opened/);
      await child.endInput();
      const [exit] = await Array.fromAsync(child.exit);
      assert.deepEqual(exit, { code: 0, signal: null });
      const result = JSON.parse(Buffer.concat(await stdout).toString());
      assert.equal(result.model, 'selected');
      assert.equal(result.defaultModel, 'admitted-model');
      assert.equal(result.workspace, root);
      assert.equal(result.command, process.execPath);
      assert.notEqual(result.cwd, root);
      await assert.rejects(realpath(result.cwd), { code: 'ENOENT' });
    },
  });
});

test(
  'a declared catalog with cwd=workspace runs in the authorized workspace with an ephemeral runHome',
  { timeout: 45_000 },
  async (t) => {
    const root = await createAgentLaunchHome();
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'declared-catalog-ws-')));
    t.after(() =>
      Promise.all([rm(root, { recursive: true, force: true }), rm(workspace, { recursive: true, force: true })]),
    );
    await writeFile(
      join(root, 'catalog-ws.mjs'),
      [
        'import {readFileSync} from "node:fs";',
        'const input = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE));',
        'console.log(JSON.stringify({ workspace: input.workspace, runHome: input.runHome, cwd: process.cwd() }));',
      ].join('\n'),
    );
    const plan = agentAdapterLaunchPlanSchema.parse({
      id: 'fixture-workspace-catalog',
      action: 'catalog',
      cwd: 'workspace',
      transport: 'stdio',
      args: [],
      executable: { source: 'packageNode', command: 'catalog-ws.mjs' },
    });
    await declaredDiscoveryProcess({
      action: 'catalog',
      plans: [plan],
      packageRoot: root,
      cwd: workspace,
      signal: t.signal,
      lifetime: t.signal,
      async assertCurrent() {},
      async run({ requestId, planId }, { openProcess }) {
        assert.ok(openProcess);
        const child = await openProcess({ hostSessionId: requestId, planId }, t.signal);
        const stdout = Array.fromAsync(child.stdout);
        await child.endInput();
        const [exit] = await Array.fromAsync(child.exit);
        assert.deepEqual(exit, { code: 0, signal: null });
        const result = JSON.parse(Buffer.concat(await stdout).toString());
        assert.equal(result.cwd, workspace);
        assert.equal(result.workspace, workspace);
        assert.notEqual(result.runHome, workspace);
        await assert.rejects(realpath(result.runHome), { code: 'ENOENT' });
      },
    });
  },
);

test('declared detect excludes ambient runtime options and observes caller abort', async (t) => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--no-warnings';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  });
  const detect = (signal: AbortSignal) =>
    declaredDiscoveryProcess({
      action: 'detect',
      plans: [
        agentAdapterLaunchPlanSchema.parse({
          ...node,
          id: 'fixture-detect',
          action: 'detect',
          cwd: 'privateHome',
          args: ['-p', 'JSON.stringify({ version: process.version, nodeOptions: process.env.NODE_OPTIONS })'],
        }),
      ],
      signal,
      lifetime: t.signal,
      async assertCurrent() {},
      async run({ requestId, planId }, { openProcess }) {
        assert.ok(openProcess);
        const child = await openProcess({ hostSessionId: requestId, planId }, signal);
        await child.endInput();
        const [stdout, [exit]] = await Promise.all([Array.fromAsync(child.stdout), Array.fromAsync(child.exit)]);
        assert.deepEqual(exit, { code: 0, signal: null });
        return JSON.parse(Buffer.concat(stdout).toString());
      },
    });
  assert.deepEqual(await detect(t.signal), { version: process.version });
  const controller = new AbortController();
  const pending = detect(controller.signal);
  queueMicrotask(() => controller.abort());
  await assert.rejects(pending, { name: 'AbortError' });
});

test('cold concurrent detect probes converge inside the detection budget', { timeout: 30_000 }, async (t) => {
  const plans = [1, 2, 3].map((index) =>
    agentAdapterLaunchPlanSchema.parse({
      ...node,
      id: `fixture-cold-detect-${index}`,
      action: 'detect',
      cwd: 'privateHome',
      args: ['-p', JSON.stringify(`ready-${index}`)],
    }),
  );
  const detect = (plan: (typeof plans)[number]) =>
    declaredDiscoveryProcess({
      action: 'detect',
      plans: [plan],
      signal: t.signal,
      lifetime: t.signal,
      async assertCurrent() {},
      async run({ requestId, planId }, { openProcess }) {
        assert.ok(openProcess);
        const child = await openProcess({ hostSessionId: requestId, planId }, t.signal);
        await child.endInput();
        const [stdout, [exit]] = await Promise.all([Array.fromAsync(child.stdout), Array.fromAsync(child.exit)]);
        assert.deepEqual(exit, { code: 0, signal: null });
        return Buffer.concat(stdout).toString().trim();
      },
    });
  const started = performance.now();
  const detected = await Promise.all(plans.map((plan) => detect(plan)));
  const elapsed = performance.now() - started;
  assert.deepEqual(detected, ['ready-1', 'ready-2', 'ready-3']);
  assert.ok(elapsed <= 4_500, `cold concurrent detection took ${Math.round(elapsed)}ms`);
});
test(
  'a retired Windows diagnostic launch clears its unlinked Job owner record',
  { skip: process.platform !== 'win32', timeout: 45_000 },
  async (t) => {
    const root = await createAgentLaunchHome();
    const dataDir = join(root, 'data');
    const previousDataDir = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = dataDir;
    t.after(async () => {
      if (previousDataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousDataDir;
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(join(root, 'diagnostic.mjs'), 'console.log("fixture diagnostic ready"); process.stdin.resume();');
    const plan = agentAdapterLaunchPlanSchema.parse({
      id: 'fixture-diagnostic',
      action: 'openSession',
      diagnosticOnly: true,
      cwd: 'privateHome',
      transport: 'stdio',
      args: [],
      executable: { source: 'packageNode', command: 'diagnostic.mjs', nativeInput: {} },
    });
    const invocationId = 'fixture-diagnostic';
    const child = await openDeclaredAgentConnection(
      { plan, packageRoot: root },
      {
        invocationId,
        cwd: root,
        args: [],
        env: {},
        signal: t.signal,
        async assertCurrent() {},
      },
    );
    const owner = await (async () => {
      const output = await child.stdout[Symbol.asyncIterator]().next();
      assert.equal(output.done, false);
      assert.equal(Buffer.from(output.value).toString().trim(), 'fixture diagnostic ready');
      assert.deepEqual(readWindowsJobNamesLinkedToSync(invocationId, dataDir), []);
      const { records, invalidPaths } = await readWindowsJobOwnerRecords(dataDir);
      assert.deepEqual(invalidPaths, []);
      assert.equal(records.length, 1);
      assert.equal((await queryWindowsJobStopEvidence(records[0])).verdict, 'present');
      return records[0];
    })().finally(() => child.terminate());
    assert.equal((await queryWindowsJobStopEvidence(owner)).verdict, 'absent');
    assert.deepEqual(await readWindowsJobOwnerRecords(dataDir), { records: [], invalidPaths: [] });
  },
);

test('a signed history plan projects only one physical database into its private helper', async (t) => {
  await ensureCatRegistryPopulated();
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'agent-native-history-fixture-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const nativeRoot = join(fixture, 'native');
  const packageRoot = join(fixture, 'package');
  const workspace = join(fixture, 'workspace');
  const userHome = join(fixture, 'home');
  await Promise.all([nativeRoot, packageRoot, workspace, userHome].map((path) => mkdir(path)));
  const database = join(nativeRoot, 'member.db');
  const outside = join(fixture, 'outside.db');
  await Promise.all([writeFile(database, 'native history fixture'), writeFile(outside, 'outside fixture')]);
  const homeName = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const names = ['FIXTURE_HOME', 'FIXTURE_DB', homeName];
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env[homeName] = userHome;
  process.env.FIXTURE_HOME = nativeRoot;
  process.env.FIXTURE_DB = 'member.db';
  await writeFile(
    join(packageRoot, 'history.mjs'),
    [
      'import { readFileSync } from "node:fs";',
      'const input = JSON.parse(readFileSync(process.env.AGENT_ADAPTER_INPUT_FILE));',
      'console.log(JSON.stringify({ files: input.nativeEnvironment, scope: input.localSession }));',
    ].join('\n'),
  );
  const plan = agentAdapterLaunchPlanSchema.parse({
    id: 'history',
    action: 'listLocalSessions',
    executable: {
      source: 'packageNode',
      command: 'history.mjs',
      nativeInput: {
        nativePathEnvironment: ['FIXTURE_HOME'],
        nativeFileEnvironment: [
          {
            name: 'FIXTURE_DB',
            relativeTo: { default: { directory: '.native', environment: 'FIXTURE_HOME' } },
          },
        ],
      },
    },
    transport: 'stdio',
    cwd: 'workspace',
    args: [],
  });
  assert.equal(agentAdapterLaunchPlanSchema.safeParse({ ...plan, action: 'startTurn' }).success, false);
  const instance = { packageDigest: 'signed-history-fixture', lifecycleRevision: 1 };
  const transport = createAgentLaunchTransport({
    activation: t.signal,
    packageDigest: instance.packageDigest,
    packageRoot,
    plans: [plan],
    fileResources: [{ id: 'history', root: 'profile', path: '.native', access: 'directory', suffix: '.db' }],
    managedProfile: { scope: 'member', implementation: 'fixture/history' },
    readAuthority: async () => ({ instance, lifetime: t.signal }),
    assertMember: () => {},
    async invoke(_action, params, signal, ports) {
      const child = await ports.openProcess({ hostSessionId: String(params.sessionId), planId: plan.id }, signal);
      try {
        await child.endInput();
        const [stdout, [exit]] = await Promise.all([Array.fromAsync(child.stdout), Array.fromAsync(child.exit)]);
        assert.deepEqual(exit, { code: 0, signal: null });
        return JSON.parse(Buffer.concat(stdout).toString());
      } finally {
        await child.terminate();
      }
    },
  });
  const run = (sessionId: string) =>
    transport('listLocalSessions', { sessionId, limit: 2 }, t.signal, {
      action: 'listLocalSessions',
      cwd: workspace,
      roleId: 'opus',
      localSession: { cwd: workspace, invocationId: sessionId, timeoutMs: 8000, limit: 2, forImport: true },
    });
  assert.deepEqual(await run('within-root'), {
    scope: { limit: 2 },
    files: { FIXTURE_HOME: nativeRoot, FIXTURE_DB: database },
  });
  process.env.FIXTURE_DB = outside;
  assert.deepEqual(await run('elsewhere'), {
    scope: { limit: 2 },
    files: { FIXTURE_HOME: nativeRoot, FIXTURE_DB: null },
  });
});

async function createPathCacheFixture(command: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-path-cache-')));
  const a = join(root, 'a');
  const b = join(root, 'b');
  await Promise.all([mkdir(a), mkdir(b)]);
  const filename = process.platform === 'win32' ? `${command}.exe` : command;
  const writeExecutable = async (directory: string) => {
    const path = join(directory, filename);
    await writeFile(path, '', { mode: 0o700 });
    return path;
  };
  return { root, a, b, writeExecutable };
}

test('executable cache re-resolves a deleted first PATH hit without changing PATH', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const previousPath = process.env.PATH;
  const fixture = await createPathCacheFixture('fixture-cache-same-path');
  t.after(async () => {
    t.mock.timers.reset();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(fixture.root, { recursive: true, force: true });
  });
  const command = 'fixture-cache-same-path';
  const firstFile = await fixture.writeExecutable(fixture.a);
  const secondFile = await fixture.writeExecutable(fixture.b);
  process.env.PATH = [fixture.a, fixture.b].join(delimiter);
  const first = await verifyPlanExecutable({ source: 'path', command });
  assert.equal(first?.declared.path, await realpath(firstFile));
  await rm(firstFile);
  const second = await verifyPlanExecutable({ source: 'path', command });
  assert.equal(second?.declared.path, await realpath(secondFile));
});

test('executable cache invalidates verified hits when PATH changes and the old file remains', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const previousPath = process.env.PATH;
  const fixture = await createPathCacheFixture('fixture-cache-path-change');
  t.after(async () => {
    t.mock.timers.reset();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(fixture.root, { recursive: true, force: true });
  });
  const command = 'fixture-cache-path-change';
  const firstFile = await fixture.writeExecutable(fixture.a);
  const secondFile = await fixture.writeExecutable(fixture.b);
  process.env.PATH = fixture.a;
  const first = await verifyPlanExecutable({ source: 'path', command });
  assert.equal(first?.declared.path, await realpath(firstFile));
  process.env.PATH = fixture.b;
  const second = await verifyPlanExecutable({ source: 'path', command });
  assert.equal(second?.declared.path, await realpath(secondFile));
});

test('executable cache re-resolves a miss after PATH changes to a providing directory', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const previousPath = process.env.PATH;
  const fixture = await createPathCacheFixture('fixture-cache-miss');
  t.after(async () => {
    t.mock.timers.reset();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(fixture.root, { recursive: true, force: true });
  });
  const command = 'fixture-cache-miss';
  const present = await fixture.writeExecutable(fixture.b);
  process.env.PATH = fixture.a;
  assert.equal(await verifyPlanExecutable({ source: 'path', command }), undefined);
  process.env.PATH = fixture.b;
  const recovered = await verifyPlanExecutable({ source: 'path', command });
  assert.equal(recovered?.declared.path, await realpath(present));
});
