import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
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

test(
  'installed official V2 Workers inspect only the frozen version command and publish the active binding',
  { timeout: 90_000 },
  async (t) => {
    const parent = resolve(tmpdir());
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
      const node = JSON.stringify(process.execPath);
      const script = join(bin, id + '.cjs');
      const wrapper = join(bin, executable + (process.platform === 'win32' ? '.cmd' : ''));
      await writeFile(
        script,
        [
          'const {cwd, env, argv}=process;',
          "if (argv[2] !== '--version' || env.H9_DETECT_TEST_SECRET || !cwd().includes('agent-version-probe-')) process.exit(22);",
          "process.stdout.write('Fixture 1.2.3');",
        ].join('\n'),
      );
      await writeFile(
        wrapper,
        process.platform === 'win32'
          ? '@echo off\r\n' + node + ' "%~dp0' + id + '.cjs" %*\r\n'
          : '#!/bin/sh\nexec ' + node + ' "' + script + '" "$@"\n',
        { mode: 0o755 },
      );
      invalidateCliCommand(executable);
      const found = resolveCliCommand(executable);
      assert.ok(found, executable);
      assert.equal(await realpath(found), await realpath(wrapper), 'only the isolated version fixture may run');
    }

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
        assert.deepEqual(entry?.carriers, ['cli', 'acp']);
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
      const selected = await detect(ref);
      assert.equal(selected.statusCode, 200, selected.payload);
      assert.equal(selected.json().adapterOrigin.packageDigest, admission.instance.packageDigest);
      const state = selected.json().candidates[0].state;
      assert.equal(state.status, 'ready');
      assert.equal(state.version, '1.2.3');
      if (id === 'agy') {
        assert.equal(state.requiresSetup, true);
        assert.equal(state.requiresExplicitModel, true);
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
