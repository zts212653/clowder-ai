import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createAgentLaunchHome,
  readAgentAssetPaths,
} from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-transport.js';

test('an admitted callback carrier is persisted before the native process reads its settings', async (t) => {
  const root = await createAgentLaunchHome();
  const workspace = await createAgentLaunchHome(root);
  const packageRoot = await createAgentLaunchHome(root);
  const selected = process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS;
  const dataRoot = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = workspace;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(async () => {
    if (selected === undefined) delete process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS;
    else process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = selected;
    if (dataRoot === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = dataRoot;
    await rm(root, { recursive: true, force: true });
  });
  const entry = join(packageRoot, 'launch.mjs');
  await writeFile(join(packageRoot, 'hook.mjs'), '// declared hook');
  await writeFile(
    entry,
    [
      "import { readFile } from 'node:fs/promises';",
      "const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));",
      'const { compactionHook, credentialFile } = input;',
      "const credential = credentialFile ? JSON.parse(await readFile(credentialFile, 'utf8')) : undefined;",
      "console.log(JSON.stringify({ compactionHook, privateCredential: credential?.callbackToken === 'fixture-hook-token' }));",
    ].join('\n'),
  );
  const activation = new AbortController().signal;
  const admissions = [];
  const execute = createAgentLaunchTransport({
    plans: ['normal', 'read_only'].map((mode) => ({
      id: 'fixture-' + mode,
      action: 'startTurn',
      mode,
      cwd: 'workspace',
      transport: 'stdio',
      args: [],
      executable: {
        source: 'packageNode',
        command: 'launch.mjs',
        nativeInput: {
          compactionHook: { identity: 'fixture-carrier', script: 'hook.mjs' },
        },
      },
    })),
    activation,
    packageRoot,
    packageDigest: 'fixture-digest',
    managedProfile: { scope: 'session', implementation: 'fixture' },
    readAuthority: async () => ({
      instance: { packageDigest: 'fixture-digest', lifecycleRevision: 1 },
      lifetime: activation,
    }),
    assertMember() {},
    async invoke(action, params, signal, ports) {
      if (action === 'release') return;
      const opening = params.sessionId === 'ordinary';
      const process = await ports.openProcess(
        { hostSessionId: params.sessionId, planId: opening ? 'fixture-normal' : 'fixture-read_only' },
        signal,
      );
      assert.deepEqual(admissions, ['fixture-carrier']);
      try {
        const [output, [exit]] = await Promise.all([Array.fromAsync(process.stdout), Array.fromAsync(process.exit)]);
        assert.equal(exit.code, 0);
        return JSON.parse(Buffer.concat(output).toString('utf8'));
      } finally {
        await process.terminate();
      }
    },
  });
  const context = {
    action: 'startTurn',
    cwd: workspace,
    invocationId: 'fixture-invocation',
    nativeMcp: {
      callbackEnv: {
        CAT_CAFE_CAT_ID: 'fixture',
        CAT_CAFE_THREAD_ID: 'fixture-thread',
        CAT_CAFE_API_URL: 'http://127.0.0.1:1',
        CAT_CAFE_INVOCATION_ID: 'fixture-invocation',
        CAT_CAFE_CALLBACK_TOKEN: 'fixture-hook-token',
      },
    },
    async recordCompactionCarrier(identity) {
      admissions.push(identity);
    },
  };
  const result = await execute('startTurn', { sessionId: 'ordinary' }, t.signal, context);
  assert.equal(result.compactionHook.identity, 'fixture-carrier');
  assert.equal(result.compactionHook.script, join(packageRoot, 'hook.mjs'));
  assert.equal(result.privateCredential, true);
  const readOnly = await execute('startTurn', { sessionId: 'read-only' }, t.signal, {
    ...context,
    toolExecutionPolicy: { mode: 'read_only' },
  });
  assert.deepEqual(readOnly, { privateCredential: false });
  await execute('release', { sessionId: 'ordinary' }, t.signal);
  await execute('release', { sessionId: 'read-only' }, t.signal);
});

test('carrier assets cannot escape the verified package through a junction or a parent path', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f296-physical-carrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'verified');
  const external = join(root, 'external');
  await mkdir(packageRoot);
  await mkdir(external);
  await writeFile(join(external, 'hook.mjs'), '// outside verified package');
  await symlink(external, join(packageRoot, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
  const read = (path) => readAgentAssetPaths([{ id: 'script', path }], packageRoot);
  await assert.rejects(read('assets/hook.mjs'));
  await assert.rejects(read('../external/hook.mjs'));
  await assert.rejects(read('absent.mjs'));
  await writeFile(join(packageRoot, 'hook.mjs'), '// verified');
  assert.equal(await readFile((await read('hook.mjs')).script, 'utf8'), '// verified');
});
