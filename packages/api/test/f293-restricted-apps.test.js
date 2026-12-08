import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { planCodexV2LiveProcess } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-live-launch.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { executionFixture } from './helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const cliSpawnUrl = import.meta.resolve('../dist/utils/cli-spawn.js');
const captureUrl =
  'data:text/javascript,' +
  encodeURIComponent(
    'export { isCliError, isCliTimeout, isLivenessWarning } from ' +
      JSON.stringify(cliSpawnUrl) +
      ';' +
      'export async function* spawnCli(launch) { yield { args: launch.args }; }',
  );
const captureSpawn = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === cliSpawnUrl && context.parentURL?.endsWith('/agent-adapter-native-process.js'))
      return { url: captureUrl, shortCircuit: true };
    return resolved;
  },
});
const { grantAgentAdapterCodexExec } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js'
);
captureSpawn.deregister();

function assertAppsDisabled(args) {
  const hasFlag = (flag, feature) =>
    args.includes(flag + '=' + feature) || args.some((arg, index) => arg === flag && args[index + 1] === feature);
  for (const feature of ['apps', 'plugins']) {
    assert.ok(hasFlag('--disable', feature), 'needs native --disable ' + feature);
    assert.ok(!hasFlag('--enable', feature), 'must not enable ' + feature);
  }
}

test('read-only exec retains the Apps fence even when member config requests Apps', async (t) => {
  const parent = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(parent, 'read-only-apps-')));
  const windows = process.platform === 'win32';
  const command = join(root, windows ? 'codex.cmd' : 'codex');
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    invalidateCliCommand('codex');
    assert.equal(dirname(root), parent);
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(command, windows ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.PATH = root + delimiter + (previousPath ?? '');
  invalidateCliCommand('codex');
  const resolved = realpathSync(resolveCliCommand('codex'));
  assert.equal(windows ? resolved.toLowerCase() : resolved, windows ? command.toLowerCase() : command);

  const model = 'gpt-6.1-sol';
  const instructions = 'fixture instructions';
  const prompt = 'read-only probe';
  const hostSessionId = 'read-only-apps';
  const request = {
    catId: 'read-only-apps',
    activationSignal: t.signal,
    hostSession: {
      sessionId: hostSessionId,
      cwd: root,
      instructions,
      prompt,
      model,
      hostOptions: {
        cliConfigArgs: ['--enable', 'apps', '--enable', 'plugins'],
        toolExecutionPolicy: { mode: 'read_only' },
        executionPreferences: { clientId: 'openai', carrier: 'cli', nativeAuthentication: true, model },
      },
    },
  };
  const opened = grantAgentAdapterCodexExec({ ...request, action: 'openSession' });
  assert.ok(opened?.prepare);
  await opened.prepare({ hostSessionId, instructions, model }, t.signal);
  const started = grantAgentAdapterCodexExec({ ...request, action: 'startTurn' });
  assert.ok(started?.run);
  const frames = await Array.fromAsync(
    await started.run(
      {
        hostSessionId,
        stdin: prompt,
        args: [
          'exec',
          '--json',
          '-c',
          'developer_instructions=' + JSON.stringify(instructions),
          '--model',
          model,
          '--',
          '-',
        ],
      },
      t.signal,
    ),
  );
  const [launch, terminal] = frames;
  assert.deepEqual(terminal, { kind: 'exit', code: 0 });
  assert.equal(launch.kind, 'record');
  assertAppsDisabled(launch.value.args);
  assert.ok(launch.value.args.includes('--ignore-user-config'));
});

test('Live thread cannot revive Apps through its configure result', async (t) => {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  const { manifest, version } = admission.packageRecord;
  const archive = new URL(
    import.meta.resolve('../src/domains/plugin/bundled-packages/official.agent-codex/' + version + '/package.tgz'),
  );
  const bytes = readFileSync(archive);
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), admission.instance.packageDigest);
  const f = await executionFixture(t, '// placeholder', { manifest });
  await promisify(execFile)('tar', ['-xf', fileURLToPath(archive), '-C', f.root, '--strip-components', '1'], {
    windowsHide: true,
  });
  const { packageDigest, provenance } = admission.packageRecord;
  await f.runtime.start('instance', { ...f.record, packageDigest, provenance });

  const cwd = join(f.root, 'workspace');
  const credentialHome = join(f.root, 'native-home');
  const programData = join(f.root, 'policy');
  for (const path of [cwd, credentialHome, programData]) mkdirSync(path);
  const oldProgramData = process.env.ProgramData;
  process.env.ProgramData = programData;
  t.after(() => {
    if (oldProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = oldProgramData;
  });
  let configurations = 0;
  const plan = await planCodexV2LiveProcess(
    {
      cwd,
      profile: { credentialHome },
      inherited: { HOME: f.root, USERPROFILE: f.root, CODEX_HOME: credentialHome, ProgramData: programData },
      live: {
        call: {
          async configure() {
            configurations++;
            return { mcp_servers: {}, features: { apps: true, plugins: true } };
          },
        },
      },
      callbackEnv: {},
    },
    t.signal,
  );
  assert.equal(configurations, 1);
  assertAppsDisabled(plan.args);

  const output = new PassThrough();
  const stderr = new PassThrough();
  const exits = new PassThrough({ objectMode: true });
  let threadStart;
  const nativeId = 'e91ef225-2806-4243-a769-000000000021';
  const hostSessionId = 'f293-live';
  async function close() {
    if (output.writableEnded) return;
    output.end();
    stderr.end();
    exits.end({ code: 0, signal: null });
  }
  t.after(close);
  const ports = projectAgentAdapterPorts(declaration, 'openSession', t.signal, {
    async openProcess(request) {
      assert.deepEqual(request, { hostSessionId, args: ['app-server'] });
      return {
        stdout: output[Symbol.asyncIterator](),
        stderr: stderr[Symbol.asyncIterator](),
        exit: exits[Symbol.asyncIterator](),
        endInput: close,
        terminate: close,
        async write(bytes) {
          const request = JSON.parse(Buffer.from(bytes).toString());
          if (request.method === 'initialized') return;
          const reply = (result) => output.write(JSON.stringify({ id: request.id, result }) + '\n');
          switch (request.method) {
            case 'initialize':
              reply({ userAgent: 'clowder-ai/0.173.0 (fixture; x86_64)' });
              break;
            case 'account/read':
              reply({
                userId: 'fixture-user',
                account: { type: 'chatgpt' },
                workspaceRouting: { chatgptAccountId: 'fixture-workspace' },
              });
              break;
            case 'thread/start':
              assert.equal(threadStart, undefined);
              threadStart = request.params;
              reply({ thread: { id: nativeId, cwd, modelProvider: 'openai' } });
              break;
            default:
              assert.fail('Unexpected fixture RPC: ' + request.method);
          }
        },
      };
    },
    async authorizeAccount(proof) {
      return /^[a-f0-9]{64}$/.test(proof);
    },
  });
  const opened = await f.runtime.invoke(
    'instance',
    'codex-app-server.openSession',
    {
      sessionId: hostSessionId,
      cwd,
      nativePolicy: plan.nativePolicy,
      liveMcpServers: plan.liveMcpServers,
    },
    { signal: t.signal, nativeRuntime: ports },
  );
  assert.deepEqual(opened, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  assert.ok(threadStart);
  assert.equal(threadStart.sandbox, 'read-only');
  assert.equal(threadStart.approvalPolicy, 'never');
  for (const feature of ['apps', 'plugins']) {
    // An omitted override inherits the startup fence. Neither RPC form may re-enable it.
    const overrides = [threadStart.config?.features?.[feature], threadStart.config?.['features.' + feature]];
    assert.ok(overrides.every((value) => value === undefined || value === false));
  }
  await close();
});
