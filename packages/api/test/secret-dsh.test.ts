import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import { openDeclaredAgentConnection } from '../src/domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import { createDshConnectionDiagnostic } from '../src/routes/agent-adapters/dsh-connection-diagnostic.js';

test('diagnostics admit only a signed-helper plan isolated from ordinary turns', () => {
  const plan = {
    id: 'fixture-diagnostic',
    action: 'openSession',
    diagnosticOnly: true,
    executable: { source: 'packageNode', command: 'dist/native-helper.mjs', nativeInput: {} },
    args: ['diagnostic'],
    transport: 'stdio',
    cwd: 'privateHome',
  };
  assert.equal(agentAdapterLaunchPlanSchema.safeParse(plan).success, true);
  for (const change of [
    { action: 'startTurn' },
    { cwd: 'workspace' },
    { executable: { source: 'path', command: 'node' } },
    { executable: { source: 'packageNode', command: 'dist/native-helper.mjs', nativeInput: { command: 'dsh' } } },
  ]) {
    assert.equal(agentAdapterLaunchPlanSchema.safeParse({ ...plan, ...change }).success, false);
  }
});

for (const check of ['setup', 'member'] as const) {
  test('Host projects exact DSH ' + check + ' launch coordinates and awaits process retirement', async (t) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-signed-connection-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const mode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    t.after(() => {
      if (mode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = mode;
    });
    const result = { outcome: 'passed', sessionId: 'exact-session' };
    const preferences = { model: '["provider","model"]', effort: 'high' };
    let rechecks = 0;
    let retired = false;
    const run = createDshConnectionDiagnostic(async (ref, input) => {
      assert.equal(ref.pluginId, 'official.agent-dsh');
      assert.equal(input.cwd, root);
      assert.deepEqual(input.args, ['--profile', 'acp']);
      assert.deepEqual(input.recipe?.preferences, preferences);
      assert.equal(input.recipe?.check, check);
      assert.equal(input.env.DSH_HOME, root);
      await input.assertCurrent();
      return {
        stdout: (async function* () {
          yield Buffer.from(JSON.stringify(result));
        })(),
        stderr: (async function* () {})(),
        async *exit() {
          yield { code: 0, signal: null };
        },
        async write() {
          assert.fail('the signed helper needs only frozen startup');
        },
        async endInput() {},
        async terminate() {
          retired = true;
        },
      };
    });
    assert.deepEqual(
      await run({
        workspace: root,
        launch: { command: process.execPath, args: ['--profile', 'acp'], cwd: root, env: { DSH_HOME: root } },
        preferences,
        servers: [],
        check,
        signal: new AbortController().signal,
        async assertCurrent() {
          rechecks += 1;
        },
      }),
      result,
    );
    assert.equal(retired, true);
    assert.equal(rechecks, 2);
  });
}

const packageRoot = process.env.TEST_DSH_DIAGNOSTIC_PACKAGE_ROOT;
test(
  'Host Gatekeeper opens the paired DSH helper in an owned process and retires its tree',
  {
    skip: !packageRoot,
    timeout: 45_000,
  },
  async (t) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-signed-process-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const mode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
    t.after(() => {
      if (mode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
      else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = mode;
    });
    const beforeCredential = process.env.DSH_FIXTURE_SOURCE;
    process.env.DSH_FIXTURE_SOURCE = 'isolated-credential-slot';
    t.after(() => {
      if (beforeCredential === undefined) delete process.env.DSH_FIXTURE_SOURCE;
      else process.env.DSH_FIXTURE_SOURCE = beforeCredential;
    });
    const entry = join(root, 'dsh', 'lib', 'bin.js');
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(
      join(root, 'dsh/package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.3', type: 'module' }),
    );
    await writeFile(
      entry,
      `
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const flags = JSON.parse(readFileSync(process.argv.at(-1), 'utf8'));
if (!flags[0].insert[0].name.match(/secret-dsh-plugin.mjs$/)) process.exit(1);
if (process.env.DSH_FIXTURE_SOURCE !== 'isolated-credential-slot') process.exit(2);
const api = createInterface({ input: process.stdin });
const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
for await (const line of api) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') send({ id, result: { sessionId: 'isolated-native-id' } });
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'isolated-native-id', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH_CONNECTION_OK' },
    } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
}
`,
    );
    const physicalPackageRoot = await realpath(packageRoot!);
    const manifest = JSON.parse(await readFile(join(physicalPackageRoot, 'agent-adapter-v2.json'), 'utf8'));
    const plan = agentAdapterLaunchPlanSchema.parse(
      manifest.adapters[0].launchPlan.find((entry: { diagnosticOnly?: true }) => entry.diagnosticOnly),
    );
    const run = createDshConnectionDiagnostic((_ref, options) =>
      openDeclaredAgentConnection({ plan, packageRoot: physicalPackageRoot }, options),
    );
    const outcome = await run({
      launch: { command: process.execPath, args: [entry, '--profile', 'acp'], cwd: root, env: { DSH_HOME: root } },
      workspace: root,
      preferences: {},
      credentialEnvName: 'DSH_FIXTURE_SOURCE',
      servers: [],
      check: 'setup',
      signal: AbortSignal.timeout(30_000),
      async assertCurrent() {},
    });
    assert.deepEqual(outcome, { outcome: 'passed', sessionId: 'isolated-native-id' });
  },
);
