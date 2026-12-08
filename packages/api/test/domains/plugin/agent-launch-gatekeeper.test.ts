import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import { projectAgentAdapterProcess } from '../../../src/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import {
  admitsAgentLaunchPlans,
  captureAgentLaunchInput,
  createAgentLaunchProcess,
} from '../../../src/domains/plugin/declared/agent-adapter/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../../../src/domains/plugin/declared/agent-adapter/agent-launch-transport.js';

const node = agentAdapterLaunchPlanSchema.parse({
  id: 'fixture',
  action: 'openSession',
  executable: { source: 'path', command: basename(process.execPath) },
  args: [
    '-e',
    'console.log(JSON.stringify({cwd: process.cwd(), home: process.env.HOME, secret: process.env.S1_2_UNRELATED_SECRET, model: process.argv[1]}))',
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
  assert.equal(snapshot.workspace, workspace);
  assert.equal(snapshot.args.at(-1), 'model');
  assert.notEqual(
    (await captureAgentLaunchInput(node, { ...scope, model: 'updated' })).fingerprint,
    snapshot.fingerprint,
  );
  await rename(workspace, join(root, 'former-workspace'));
  await symlink(outside, workspace, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(captureAgentLaunchInput(node, scope), /workspace is outside/);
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
  assert.equal(stderr, '');
  assert.deepEqual(exit.value, { code: 0, signal: null });
  const result = JSON.parse(stdout);
  assert.equal(result.cwd, workspace);
  assert.equal(result.model, 'fixture-model');
  assert.equal(result.secret, undefined);
  assert.notEqual(result.home, workspace);
  assert.notEqual(result.home, process.env.HOME);
  await assert.rejects(realpath(result.home), { code: 'ENOENT' });
});
