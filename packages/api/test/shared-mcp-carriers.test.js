import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveConfiguredMemberMcpFamilies } from '../dist/config/capabilities/member-mcp-families.js';
import { reconcileCatRegistry } from '../dist/config/cat-registry-reconciliation.js';
import { prepareSharedMcpLaunch } from '../dist/domains/cats/services/agents/invocation/shared-mcp-launch.js';
import {
  generateOpenCodeRuntimeConfig,
  summarizeOpenCodeRuntimeConfigForDebug,
} from '../dist/domains/cats/services/agents/providers/opencode-config-template.js';
import { createAcpStdioLeases } from '../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { resolveCatCafeDataRoot } from '../dist/utils/cli-process-ownership.js';
import { buildChildEnv } from '../dist/utils/cli-spawn.js';
import { scriptedAcpMember } from './helpers/configured-acp-member.js';
import './helpers/setup-cat-registry.js';

const families = ['collab', 'memory', 'signals', 'limb', 'audio'];

test('a failed ACP turn close preserves the completed turn and releases its lease', async (t) => {
  let closes = 0;
  const service = scriptedAcpMember({
    config: { id: 'kimi', clientId: 'kimi', defaultModel: 'fixture', mcpSupport: false },
    projectRoot: '/tmp',
    client: {
      agentCapabilities: { sessionCapabilities: { close: {} } },
      async newSession() {
        return { sessionId: 'fixture-close-session' };
      },
      async closeSession() {
        closes++;
        throw new Error('fixture-close-failed');
      },
      async *promptStream(sessionId) {
        yield { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } };
        return 'end_turn';
      },
    },
  });
  t.after(() => service.stop());
  const messages = await Array.fromAsync(
    service.invoke('fixture', {
      callbackEnv: {
        CAT_CAFE_MCP_TRANSPORT: 'shared',
        CAT_CAFE_CREDENTIAL_FILE: '/fixture/turn.json',
      },
    }),
  );
  assert.equal(messages.at(-1).providerOutcome, 'completed');
  assert.equal(closes, 1);
  assert.equal(service.getMetrics().activeLeaseCount, 0);
  assert.equal(service.getMetrics().liveProcessCount, 0);
});

test('a declared but unavailable capability source cannot grant every shared family', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-unavailable-capability-'));
  const saved = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  try {
    await assert.rejects(resolveConfiguredMemberMcpFamilies(root, 'codex'), /capabilities source/i);
  } finally {
    if (saved === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared roots use the existing Host data-root resolver, including its home-relative configuration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-data-root-'));
  const keys = ['CAT_CAFE_CONFIG_ROOT', 'CAT_CAFE_DATA_DIR', 'CAT_CAFE_MCP_TRANSPORT'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  process.env.CAT_CAFE_DATA_DIR = '~/.f333-fixture';
  process.env.CAT_CAFE_MCP_TRANSPORT = 'shared';
  mkdirSync(join(root, '.cat-cafe'));
  writeFileSync(join(root, '.cat-cafe/capabilities.json'), JSON.stringify({ version: 1, capabilities: [] }));
  try {
    const context = await prepareSharedMcpLaunch({
      catId: 'codex',
      apiUrl: 'http://127.0.0.1:3102',
      workingDirectory: root,
    });
    assert.equal(context.dataDir, resolveCatCafeDataRoot());
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP-only OpenCode projection preserves existing provider routing, aliases and omitted auth', () => {
  const config = generateOpenCodeRuntimeConfig({
    providerName: 'openai',
    models: ['gpt-6.1-sol'],
    modelAliases: { 'gpt-6.1-sol': 'fixture-upstream' },
    defaultModel: 'openai/gpt-6.1-sol',
    omitProviderAuth: true,
    mcpOnly: true,
  });
  assert.deepEqual(config.provider['openai-compat'].models['gpt-6.1-sol'], {
    id: 'fixture-upstream',
    name: 'gpt-6.1-sol',
  });
  assert.deepEqual(config.provider['openai-compat'].options, {});
  assert.equal(config.model, 'openai-compat/gpt-6.1-sol');
});

test('provider diagnostics cannot resolve MCP without the launch member and abort an already prepared OpenCode run', () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-opencode-diagnostic-'));
  const saved = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  try {
    const summary = summarizeOpenCodeRuntimeConfigForDebug({
      providerName: 'zhipu',
      models: ['glm-5.2'],
      mcpServerPath: resolve('../mcp-server/dist/index.js'),
    });
    assert.deepEqual(summary.providerKeys, ['zhipu']);
  } finally {
    if (saved === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared families consume canonical enabled sets, ACP auto-discovery and current switches without bootstrapping a catalog', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-families-'));
  const savedTemplate = process.env.CAT_TEMPLATE_PATH;
  const savedMembers = catRegistry.getAllConfigs();
  try {
    mkdirSync(join(root, '.cat-cafe'));
    copyFileSync(resolve('../../cat-template.json'), join(root, 'cat-template.json'));
    process.env.CAT_TEMPLATE_PATH = join(root, 'cat-template.json');
    const capabilities = {
      version: 1,
      capabilities: families.map((family) => ({
        id: `cat-cafe-${family}`,
        type: 'mcp',
        enabled: true,
        source: 'cat-cafe',
        mcpServer: { command: process.execPath, args: [resolve(`../mcp-server/dist/${family}.js`)] },
      })),
    };
    const capabilityPath = join(root, '.cat-cafe/capabilities.json');
    writeFileSync(capabilityPath, JSON.stringify(capabilities));
    assert.deepEqual(await resolveConfiguredMemberMcpFamilies(root, 'codex'), families);
    assert.equal(
      existsSync(join(root, '.cat-cafe/cat-catalog.json')),
      false,
      'authorization reads do not create a second member owner',
    );
    const catalog = JSON.parse(readFileSync(join(root, 'cat-template.json'), 'utf8'));
    const variant = catalog.breeds.find((breed) => breed.catId === 'codex').variants[0];
    variant.clientId = 'acp';
    variant.carrier = 'acp';
    variant.acp = { command: 'fixture-acp', mcpWhitelist: [] };
    writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(catalog));
    reconcileCatRegistry(root, new Set(catRegistry.getAllIds()));
    assert.deepEqual(
      await resolveConfiguredMemberMcpFamilies(root, 'codex'),
      families,
      'empty ACP whitelist means canonical auto-discovery',
    );
    variant.acp.mcpWhitelist = ['cat-cafe-memory'];
    writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(catalog));
    assert.deepEqual(await resolveConfiguredMemberMcpFamilies(root, 'codex'), ['memory']);
    capabilities.capabilities.find((entry) => entry.id === 'cat-cafe-memory').enabled = false;
    writeFileSync(capabilityPath, JSON.stringify(capabilities));
    assert.deepEqual(await resolveConfiguredMemberMcpFamilies(root, 'codex'), []);
    writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), '{broken');
    assert.deepEqual(
      await resolveConfiguredMemberMcpFamilies(root, 'codex'),
      [],
      'missing current ACP metadata fails closed',
    );
  } finally {
    if (savedTemplate === undefined) delete process.env.CAT_TEMPLATE_PATH;
    else process.env.CAT_TEMPLATE_PATH = savedTemplate;
    catRegistry.reset();
    for (const [id, config] of Object.entries(savedMembers)) catRegistry.register(id, config);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const transport of ['shared', 'stdio'])
  test(`${transport} launch exposes credential paths and keeps inline callback secrets out of child env`, () => {
    const env = buildChildEnv({
      CAT_CAFE_MCP_TRANSPORT: transport,
      CAT_CAFE_CREDENTIAL_FILE: '/fixture/credentials.json',
      CAT_CAFE_INVOCATION_ID: 'fixture-A',
      CAT_CAFE_CALLBACK_TOKEN: 'fixture-token-A',
      F333_FIXTURE_SETTING: 'preserved',
    });
    assert.equal(env.CAT_CAFE_CREDENTIAL_FILE, '/fixture/credentials.json');
    assert.equal(env.CAT_CAFE_INVOCATION_ID, 'fixture-A', 'non-secret hook/provenance identity survives');
    assert.equal(env.CAT_CAFE_CALLBACK_TOKEN, undefined);
    assert.equal(env.F333_FIXTURE_SETTING, 'preserved');
  });

for (const mode of ['exclusive', 'shared', 'failed-close']) {
  test('ACP turn-bound cleanup preserves sibling custody: ' + mode, async (t) => {
    const logicalCloses = [];
    const clients = [];
    const pool = createAcpStdioLeases({
      maxProcesses: 2,
      multiplex: mode !== 'exclusive',
      lifetime: t.signal,
      idleTtlMs: 60_000,
      createClient() {
        const client = {
          isAlive: true,
          isCwdIntact: true,
          initialize: async () => {},
          isSessionSafeForReuse: () => true,
          async close() {
            this.isAlive = false;
          },
          ...(mode === 'exclusive' ? {} : { agentCapabilities: { sessionCapabilities: { close: {} } } }),
          async closeSession(id) {
            logicalCloses.push(id);
            if (mode === 'failed-close') throw new Error('fixture-session-close-failed');
          },
        };
        clients.push(client);
        return client;
      },
    });
    const acquire = (id) => pool.acquire(id, t.signal);
    const first = await acquire();
    first.remember('session-A');
    const peer = await acquire();
    peer.remember('session-B');
    let replacement;
    try {
      if (mode === 'failed-close') {
        await assert.rejects(first.closeTurn(), /fixture-session-close-failed/);
        assert.equal(first.client.isAlive, true);
        await first.release();
        await assert.rejects(acquire('session-A'), /retirement is still unconfirmed/);
      } else {
        await first.closeTurn();
        await first.release();
      }
      assert.deepEqual(logicalCloses, mode === 'exclusive' ? [] : ['session-A']);
      assert.equal(peer.client.isAlive, true);
      assert.equal(first.client.isAlive, mode !== 'exclusive');
      assert.equal(pool.getMetrics().activeLeaseCount, 1);

      await peer.release();
      if (mode === 'failed-close') {
        assert.equal(first.client.isAlive, false);
        replacement = await acquire('session-A');
        assert.equal(replacement.resumeAvailable, true);
        assert.notEqual(replacement.client, first.client);
      }
    } finally {
      await first.release();
      await peer.release();
      await replacement?.release();
      await pool.stop();
    }
  });
}
