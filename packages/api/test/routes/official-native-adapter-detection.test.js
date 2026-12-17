import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { agentAdapterLaunchPlanSchema } from '@clowder-ai/agent-contract';
import Fastify from 'fastify';
import { declaredDiscoveryProcess } from '../../dist/domains/plugin/declared/agent-adapter/launch/declared-discovery-process.js';
import {
  captureDeclaredReadonlyOutput,
  DECLARED_DISCOVERY_OUTPUT_LIMITS,
  neutralDiscoveryDirectory,
} from '../../dist/domains/plugin/declared/agent-adapter/launch/declared-readonly-process.js';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { registerAgentClientLibraryRoutes } from '../../dist/routes/agent-client-library-routes.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

const clients = [
  ['agy', 'agy'],
  ['codex', 'codex'],
  ['claude-code', 'claude'],
  ['kimi', 'kimi'],
];

async function runDiscoveryPlan(plan, { packageRoot, assertCurrent = async () => {} } = {}) {
  const controller = new AbortController();
  return declaredDiscoveryProcess({
    action: 'detect',
    plans: [plan],
    packageRoot,
    lifetime: controller.signal,
    signal: controller.signal,
    assertCurrent,
    async run(_coordinates, ports) {
      const child = await ports.openProcess({ hostSessionId: 'fixture', planId: plan.id }, controller.signal);
      const chunks = [];
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
      const exits = [];
      for await (const exit of child.exit) exits.push(exit);
      return { stdout: Buffer.concat(chunks).toString('utf8'), exit: exits[0] };
    },
  });
}

test('lightweight discovery avoids the stateful provider-host and ACL rituals statically', async () => {
  const launchDir = new URL('../../dist/domains/plugin/declared/agent-adapter/launch/', import.meta.url);
  const forbidden = [
    'windows-provider-host',
    'prepareWindowsProviderHost',
    'createUnixProviderHost',
    'createAgentLaunchProcess',
    'createAgentLaunchInspection',
    'win32-fs-security',
    'createWin32PrivateDirectory',
    'createAgentLaunchHome',
    'validateProjectPath',
    'icacls',
    'powershell',
  ];
  for (const name of ['declared-discovery-process.js', 'declared-readonly-process.js']) {
    const source = await readFile(new URL(name, launchDir), 'utf8');
    for (const marker of forbidden) assert.ok(!source.includes(marker), `${name} contains ${marker}`);
  }
  const readonlySource = await readFile(new URL('declared-readonly-process.js', launchDir), 'utf8');
  assert.ok(!readonlySource.includes('randomUUID'), 'declared-readonly-process.js contains randomUUID');
  const catalog = await readFile(
    new URL('../../dist/domains/plugin/declared/agent-adapter/declared-catalog-reader.js', import.meta.url),
    'utf8',
  );
  for (const marker of ['windows-provider-host', 'prepareWindowsProviderHost', 'createUnixProviderHost', 'icacls']) {
    assert.ok(!catalog.includes(marker), `declared-catalog-reader.js contains ${marker}`);
  }
});

test('declared detection distinguishes an absent helper CLI from an inadmissible launcher', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'declared-detect-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'helper.mjs'), 'throw new Error("must not launch")');
  const plan = {
    id: 'check',
    action: 'detect',
    cwd: 'privateHome',
    args: [],
    executable: {
      source: 'packageNode',
      command: 'helper.mjs',
      nativeInput: { command: 'nonexistent-cli-for-detection-fixture' },
    },
  };
  assert.equal((await runDiscoveryPlan(plan, { packageRoot: root })).status, 'not-installed');
  if (process.platform !== 'win32') return;
  const previous = process.env.PATH;
  process.env.PATH = root + delimiter + previous;
  t.after(() => {
    process.env.PATH = previous;
  });
  await writeFile(join(root, 'invalid-wrapper.cmd'), '@echo invalid');
  plan.executable.nativeInput.command = 'invalid-wrapper';
  assert.equal((await runDiscoveryPlan(plan, { packageRoot: root })).status, 'unavailable');
});

test('bundled detect and catalog launch plans satisfy the read-only discovery contract', async () => {
  const inputs = JSON.parse(
    await readFile(new URL('../../dist/domains/plugin/bundled-agent-archive-inputs.json', import.meta.url), 'utf8'),
  );
  const expected = new Set([
    'sdk-detect',
    'sdk-catalog',
    'codex-exec-detect',
    'serve-detect',
    'serve-catalog',
    'cli-detect',
    'cli-catalog',
  ]);
  const plans = inputs.packages.flatMap(({ adapterDeclaration }) =>
    adapterDeclaration.adapters.flatMap(({ launchPlan }) => (launchPlan ?? []).filter(({ id }) => expected.has(id))),
  );
  assert.deepEqual(new Set(plans.map(({ id }) => id)), expected);
  for (const plan of plans) assert.equal(agentAdapterLaunchPlanSchema.safeParse(plan).success, true, plan.id);
});

test('packageNode discovery writes an ephemeral input.json and strips host secrets', async (t) => {
  const parent = await realpath(tmpdir());
  const packageRoot = await mkdtemp(join(parent, 'h9-discovery-package-'));
  const nativeConfig = join(packageRoot, 'native-config');
  await mkdir(nativeConfig);
  await writeFile(
    join(packageRoot, 'helper.mjs'),
    [
      'import { readFile } from "node:fs/promises";',
      'const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, "utf8"));',
      'process.stdout.write(JSON.stringify({ input, cwd: process.cwd(), home: process.env.HOME, appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, secret: process.env.H9_DISCOVERY_SECRET, npmConfig: process.env.NPM_CONFIG_REGISTRY, nodeOptions: process.env.NODE_OPTIONS }));',
    ].join('\n'),
  );
  const distributableGuard = process.env.CAT_CAFE_PUBLIC_TEST_RESOURCE_SCOPE === 'distributable';
  const saved = Object.fromEntries(
    ['H9_DISCOVERY_SECRET', 'NPM_CONFIG_REGISTRY', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_MODEL'].map(
      (name) => [name, process.env[name]],
    ),
  );
  process.env.H9_DISCOVERY_SECRET = 'fixture-secret';
  process.env.NPM_CONFIG_REGISTRY = 'https://evil.example';
  if (!distributableGuard) process.env.NODE_OPTIONS = '--no-warnings';
  process.env.CLAUDE_CONFIG_DIR = nativeConfig;
  process.env.ANTHROPIC_MODEL = 'fixture-model';
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(packageRoot, { recursive: true, force: true });
  });
  let checks = 0;
  const plan = {
    id: 'sdk-detect',
    action: 'detect',
    executable: {
      source: 'packageNode',
      command: 'helper.mjs',
      nativeInput: {
        nativePathEnvironment: ['CLAUDE_CONFIG_DIR'],
        catalogEnvironment: ['ANTHROPIC_MODEL'],
      },
    },
    args: ['detect'],
    cwd: 'privateHome',
    transport: 'stdio',
  };
  const result = JSON.parse(
    JSON.stringify(
      await runDiscoveryPlan(plan, {
        packageRoot,
        assertCurrent: async () => {
          checks++;
        },
      }),
    ),
  );
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.secret, undefined);
  assert.equal(observed.npmConfig, undefined);
  assert.equal(observed.nodeOptions, distributableGuard ? process.env.NODE_OPTIONS : undefined);
  assert.equal(observed.cwd, observed.home);
  assert.equal(observed.appData, observed.home);
  assert.equal(observed.localAppData, observed.home);
  assert.equal(dirname(observed.cwd), parent);
  assert.equal(observed.input.command, undefined);
  assert.deepEqual(observed.input.args, []);
  assert.equal(observed.input.workspace, observed.cwd);
  assert.equal(observed.input.profileHome, observed.cwd);
  assert.equal(observed.input.runHome, observed.cwd);
  assert.equal(observed.input.nativeEnvironment.CLAUDE_CONFIG_DIR, await realpath(nativeConfig));
  assert.equal(observed.input.environmentDefaults.ANTHROPIC_MODEL, 'fixture-model');
  assert.ok(checks >= 2);
  await assert.rejects(stat(observed.cwd), { code: 'ENOENT' });
});

test('discovery abort kills the process tree', { timeout: 20_000 }, async (t) => {
  const parent = await realpath(tmpdir());
  const markerDirectory = await mkdtemp(join(parent, 'h9-discovery-kill-'));
  const pidFile = join(markerDirectory, 'pid');
  t.after(() => rm(markerDirectory, { recursive: true, force: true }));
  const controller = new AbortController();
  const capture = captureDeclaredReadonlyOutput(
    {
      command: process.execPath,
      args: [
        '-e',
        `const { writeFileSync } = process.getBuiltinModule("node:fs"); writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      ],
    },
    controller.signal,
  ).catch((error) => error);
  let pid;
  for (let attempt = 0; attempt < 100 && pid === undefined; attempt++) {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => undefined));
    if (Number.isNaN(pid)) pid = undefined;
    if (pid === undefined) await delay(50);
  }
  assert.ok(pid);
  controller.abort();
  const error = await capture;
  assert.ok(error instanceof Error);
  await delay(500);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('discovery abort kills both the child and its grandchild process tree', { timeout: 20_000 }, async (t) => {
  const parent = await realpath(tmpdir());
  const markerDirectory = await mkdtemp(join(parent, 'h9-discovery-tree-'));
  const childPidFile = join(markerDirectory, 'child.pid');
  const grandchildPidFile = join(markerDirectory, 'grandchild.pid');
  t.after(() => rm(markerDirectory, { recursive: true, force: true }));
  const grandchildScript = `const { writeFileSync } = process.getBuiltinModule("node:fs"); writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const childScript = `const { spawn } = process.getBuiltinModule("node:child_process"); const { writeFileSync } = process.getBuiltinModule("node:fs"); writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
  const controller = new AbortController();
  const capture = captureDeclaredReadonlyOutput(
    { command: process.execPath, args: ['-e', childScript] },
    controller.signal,
  ).catch((error) => error);
  let childPid;
  let grandchildPid;
  for (let attempt = 0; attempt < 100 && (childPid === undefined || grandchildPid === undefined); attempt++) {
    childPid = Number(await readFile(childPidFile, 'utf8').catch(() => undefined));
    grandchildPid = Number(await readFile(grandchildPidFile, 'utf8').catch(() => undefined));
    if (Number.isNaN(childPid)) childPid = undefined;
    if (Number.isNaN(grandchildPid)) grandchildPid = undefined;
    if (childPid === undefined || grandchildPid === undefined) await delay(50);
  }
  assert.ok(childPid && grandchildPid);
  controller.abort();
  const error = await capture;
  assert.ok(error instanceof Error);
  await delay(500);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(grandchildPid, 0), { code: 'ESRCH' });
});

test('neutralDiscoveryDirectory self-heals when externally deleted', async () => {
  const first = await neutralDiscoveryDirectory();
  assert.equal((await stat(first)).isDirectory(), true);
  await rm(first, { recursive: true, force: true });
  const second = await neutralDiscoveryDirectory();
  assert.notEqual(second, first);
  assert.equal((await stat(second)).isDirectory(), true);
});

test('detect output above its 64 KiB budget is terminated', async () => {
  assert.equal(DECLARED_DISCOVERY_OUTPUT_LIMITS.detect, 64 * 1024);
  assert.equal(DECLARED_DISCOVERY_OUTPUT_LIMITS.catalog, 4 * 1024 * 1024);
  const plan = {
    id: 'detect-limit',
    action: 'detect',
    executable: { source: 'path', command: 'node' },
    args: ['-e', 'process.stdout.write("x".repeat(70 * 1024))'],
    cwd: 'privateHome',
    transport: 'stdio',
  };
  await assert.rejects(runDiscoveryPlan(plan), /output exceeded/);
});

test(
  'installed official V2 Workers publish their active binding using passive or declared version detection',
  { timeout: 90_000 },
  async (t) => {
    const parent = await realpath(tmpdir());
    const bin = await mkdtemp(join(parent, 'h9-native-detection-'));
    const names = ['PATH', 'H9_DETECT_TEST_SECRET', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ProgramData'];
    const savedEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    process.env.PATH = bin + delimiter + (savedEnv.PATH ?? '');
    process.env.H9_DETECT_TEST_SECRET = 'fixture-credential';
    process.env.CLAUDE_CONFIG_DIR = join(bin, '.claude');
    process.env.CODEX_HOME = join(bin, '.codex');
    process.env.ProgramData = join(bin, 'program-data');
    await Promise.all(
      [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.ProgramData].map((path) => mkdir(path)),
    );
    await writeFile(
      join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:24999',
          ANTHROPIC_AUTH_TOKEN: 'fixture-claude-token',
          ANTHROPIC_MODEL: 'fixture-claude-model',
        },
      }),
    );
    await writeFile(
      join(process.env.CODEX_HOME, 'config.toml'),
      [
        'model_provider = "fixture"',
        'model = "fixture-codex-model"',
        '[model_providers.fixture]',
        'base_url = "http://127.0.0.1:24999"',
        'env_key = "H9_DETECT_TEST_SECRET"',
        'wire_api = "responses"',
      ].join('\n'),
    );
    t.after(async () => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const [, executable] of clients) invalidateCliCommand(executable);
      assert.equal(dirname(bin), parent);
      await rm(bin, { recursive: true, force: true, maxRetries: 3 });
    });
    for (const [id, executable] of clients) {
      const script = join(bin, `${id}.js`);
      const log = join(bin, `${id}.calls`);
      const wrapper = join(bin, executable + (process.platform === 'win32' ? '.cmd' : ''));
      await writeFile(
        script,
        [
          'const { appendFileSync } = process.getBuiltinModule("node:fs");',
          'const { dirname } = process.getBuiltinModule("node:path");',
          `appendFileSync(${JSON.stringify(log)}, 'called\\n');`,
          'const { cwd, env, argv } = process;',
          `if (argv.length !== 3 || argv[2] !== '--version' || env.H9_DETECT_TEST_SECRET || cwd() !== env.HOME || dirname(cwd()) !== ${JSON.stringify(parent)}) process.exit(22);`,
          `process.stdout.write(${JSON.stringify(
            id === 'claude-code' ? '2.1.345 (Claude Code)\n' : 'codex-cli 1.2.3\n',
          )});`,
        ].join('\n'),
      );
      await writeFile(
        wrapper,
        process.platform === 'win32'
          ? `@node "%~dp0\\${id}.js" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
        { mode: 0o755 },
      );
      invalidateCliCommand(executable);
      const found = resolveCliCommand(executable);
      assert.ok(found, executable);
      assert.equal(await realpath(found), await realpath(wrapper), 'only the isolated version fixture may run');
    }
    const calls = (id) =>
      readFile(join(bin, `${id}.calls`), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });

    const { runtime, registry, setEnabled } = await setupBundledOfficialAgentRuntime(
      t,
      clients.map(([id]) => 'official.agent-' + id),
    );
    const app = Fastify();
    t.after(() => app.close());
    app.addHook('preHandler', async (request) => {
      request.sessionUserId = request.headers['x-test-session'];
    });
    registerAgentAccessRoutes(app, {
      inventory: runtime.inventoryStore,
      agentAdaptersV2: runtime.agentAdaptersV2,
      readCustomAcp: () => [],
    });
    registerAgentClientLibraryRoutes(app, {
      inventory: runtime.inventoryStore,
      configuration: runtime.configuration,
      packages: runtime.packages,
      registry,
      agentAdaptersV2: runtime.agentAdaptersV2,
    });
    const headers = { host: 'localhost', 'x-test-session': process.env.DEFAULT_OWNER_USER_ID ?? 'fixture-owner' };
    const detect = (adapterRef) =>
      app.inject({
        method: 'POST',
        url: '/api/agent-access/v1/detect',
        headers,
        remoteAddress: '127.0.0.1',
        payload: adapterRef ? { adapterRef, refresh: true } : {},
      });
    const assertAgyMemberChoice = async (enabled) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/agent-providers',
        headers,
        remoteAddress: '127.0.0.1',
      });
      assert.equal(response.statusCode, 200, response.payload);
      const ref = 'plugin:official.agent-agy/agy';
      const entry = response
        .json()
        .libraries.flatMap(({ clients }) => clients)
        .find((client) => client.ref === ref);
      const detected = await detect();
      assert.equal(detected.statusCode, 200, detected.payload);
      const candidate = detected.json().candidates.find(({ id }) => id === ref);
      if (enabled) {
        // Carriers are a semantic set from the signed archive declaration; the bundled
        // 7d5ed376 archive lists ACP before CLI, so compare without relying on order.
        assert.deepEqual([...(entry?.carriers ?? [])].sort(), ['acp', 'cli']);
        assert.equal(entry?.available, true);
        assert.equal(candidate?.clientId, 'google');
        assert.equal(candidate?.acp?.agentProvider, ref);
      } else {
        assert.equal(entry?.available ?? false, false);
        assert.equal(candidate, undefined);
      }
    };

    for (const [id] of clients) {
      const pluginId = 'official.agent-' + id;
      const ref = 'plugin:' + pluginId + '/' + id;
      const { admission } = officialAgentArchiveFixture(pluginId, id);
      const priorCalls = await calls(id);
      const selected = await detect(ref);
      assert.equal(selected.statusCode, 200, selected.payload);
      assert.equal(selected.json().adapterOrigin.packageDigest, admission.instance.packageDigest);
      const state = selected.json().candidates[0].state;
      assert.equal(state.status, id === 'codex' ? 'login-required' : 'ready', id);
      if (id === 'codex') {
        assert.equal(state.requiresSetup, true);
        assert.equal(state.setupTarget, 'accounts');
        assert.match(state.setupHint, /自定义.*API.*登录/);
        assert.notEqual(state.onboardingEligible, true);
      }
      const version = id === 'codex' ? '1.2.3' : id === 'claude-code' ? '2.1.345' : undefined;
      assert.equal(state.version, version, id);
      assert.equal(await calls(id), priorCalls + (version ? 'called\n' : ''), id);
      if (id === 'agy') {
        // The locally bundled agy alpha.14 archive reports a ready inspection as usable without
        // forcing setup; the earlier alpha.13 archive forced setup/model after a ready probe.
        assert.equal(state.requiresSetup, false);
        await assertAgyMemberChoice(true);
      }
      if (id === 'claude-code' || id === 'codex') {
        assert.equal(state.configurationMode, 'custom');
        assert.equal(state.configuredModel, id === 'claude-code' ? 'fixture-claude-model' : 'fixture-codex-model');
        assert.ok(!state.capabilities?.serviceTiers?.includes('fast'));
        assert.ok(!JSON.stringify(state).includes('fixture-credential'));
        assert.ok(!JSON.stringify(state).includes('fixture-claude-token'));
      }
      await setEnabled(pluginId, false);
      assert.equal((await detect(ref)).statusCode, 503);
      if (id === 'agy') await assertAgyMemberChoice(false);
    }
  },
);
