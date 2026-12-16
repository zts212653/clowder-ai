import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { planCodexV2LiveProcess } from '../dist/config/native-accounts/codex-restricted-app-server-profile.js';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { declaredCodexExecFixture, signedCodexAppServerArgs } from './helpers/declared-codex-exec.js';
import { executionFixture } from './helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

function assertAppsDisabled(args) {
  const hasFlag = (flag, feature) =>
    args.includes(flag + '=' + feature) || args.some((arg, index) => arg === flag && args[index + 1] === feature);
  for (const feature of ['apps', 'plugins']) {
    assert.ok(hasFlag('--disable', feature), 'needs native --disable ' + feature);
    assert.ok(!hasFlag('--enable', feature), 'must not enable ' + feature);
  }
}

test('read-only exec retains the Apps fence even when member config requests Apps', { timeout: 120_000 }, async (t) => {
  const cwd = await createAgentLaunchHome();
  const windows = process.platform === 'win32';
  const command = join(cwd, windows ? 'codex.cmd' : 'codex');
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(cwd, { recursive: true, force: true });
  });
  const source =
    'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify(process.argv.slice(2))));';
  if (windows) {
    writeFileSync(join(cwd, 'fixture.js'), source);
    writeFileSync(command, '@node "%~dp0\\fixture.js" %*\r\n');
  } else {
    writeFileSync(command, '#!/usr/bin/env node\n' + source, { mode: 0o700 });
  }
  writeFileSync(join(cwd, 'config.toml'), '[features]\napps=true\nplugins=true\n');
  process.env.PATH = cwd + delimiter + (previousPath ?? '');
  const exec = await declaredCodexExecFixture(t);
  const session = { sessionId: 'read-only-apps', prompt: 'read-only probe' };
  const context = {
    cwd,
    roleId: 'read-only-apps',
    model: 'gpt-6.1-sol',
    instructions: 'fixture instructions',
    nativeAccountHome: { path: cwd },
    toolExecutionPolicy: { mode: 'read_only' },
  };
  await exec.open(session, context);
  const [launch, terminal] = await exec.turn(session, context);
  assert.deepEqual(terminal, { kind: 'exit', code: 0 });
  assert.equal(launch.kind, 'record');
  assertAppsDisabled(launch.value);
  assert.ok(launch.value.includes('--ignore-user-config'));
});

test('Live thread cannot revive Apps through its configure result', { timeout: 120_000 }, async (t) => {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  assert.equal(declaration.id, 'codex');
  assert.deepEqual([...declaration.carriers].sort(), ['app_server', 'cli']);
  assert.ok(declaration.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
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
  assertAppsDisabled(await signedCodexAppServerArgs(t, plan));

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
      assert.deepEqual(request, { hostSessionId, planId: 'codex-app-server', args: [] });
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
    'codex.openSession',
    {
      sessionId: hostSessionId,
      cwd,
      carrier: 'app_server',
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
