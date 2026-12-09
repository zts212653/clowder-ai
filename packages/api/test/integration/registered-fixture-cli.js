import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { createWin32PrivateDirectory } from '../../dist/config/win32-fs-security.js';
import { InvocationRegistry } from '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { AgentRouter } from '../../dist/domains/cats/services/agents/routing/AgentRouter.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { TranscriptWriter } from '../../dist/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryContextEpochStore } from '../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { callbacksRoutes } from '../../dist/routes/callbacks.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from '../helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';

const roles = {
  opus: { pluginId: 'official.agent-claude-code', contributionId: 'claude-code', command: 'claude' },
  codex: { pluginId: 'official.agent-codex', contributionId: 'codex', command: 'codex' },
  gemini: { pluginId: 'official.agent-agy', contributionId: 'agy', command: 'agy' },
};

export async function prepareWiring(t, activeRoles, { mcpTransport = 'shared' } = {}) {
  t.after(isolateAccountAuthEnvironment());
  const { registry: nativeRegistry, projectRoot } = await setupBundledOfficialAgentRuntime(
    t,
    activeRoles.map((id) => roles[id].pluginId),
  );
  const root = await realpath(projectRoot);
  const workspace = activeRoles.includes('gemini') ? join(root, 'workspace') : root;
  await mkdir(workspace, { recursive: true });
  await mkdir(join(root, '.cat-cafe'), { recursive: true });
  await writeFile(
    join(root, '.cat-cafe', 'capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: [
        {
          id: 'cat-cafe-collab',
          type: 'mcp',
          source: 'cat-cafe',
          enabled: true,
          mcpServer: { command: 'node', args: [] },
        },
      ],
    }),
  );
  const registry = new InvocationRegistry();
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const broadcasts = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(callbacksRoutes, {
    registry,
    messageStore,
    threadStore,
    socketManager: { broadcastAgentMessage: (message) => broadcasts.push(message) },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const codexHome = activeRoles.includes('codex') ? join(root, 'codex-home') : undefined;
  if (codexHome) {
    if (process.platform === 'win32') createWin32PrivateDirectory(codexHome);
    else await mkdir(codexHome, { mode: 0o700 });
  }
  const env = {
    PATH: root + delimiter + (process.env.PATH ?? ''),
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    CAT_CAFE_MCP_CREDS_DIR: join(root, 'credentials'),
    CAT_CAFE_MCP_TRANSPORT: mcpTransport,
    API_SERVER_PORT: new URL(origin).port,
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const id of activeRoles) invalidateCliCommand(roles[id].command);
  });
  const original = catRegistry.getAllConfigs();
  catRegistry.reset();
  for (const [id, config] of Object.entries(original)) {
    if (!activeRoles.includes(id)) catRegistry.register(id, config);
  }
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(original)) catRegistry.register(id, config);
  });
  const agentRegistry = new AgentRegistry();
  const userId = 'fixture-user';
  const thread = threadStore.create(userId, 'Registered Agent wiring', workspace);
  threadStore.updateThinkingMode(thread.id, 'debug');
  let router;

  return {
    root,
    workspace,
    origin,
    registry,
    messageStore,
    broadcasts,
    service: (catId) => agentRegistry.get(catId),
    async register(id, lines, overrides = {}) {
      const ref = { pluginId: roles[id].pluginId, contributionId: roles[id].contributionId };
      assert.ok(nativeRegistry.has(ref), id);
      const config = {
        ...original[id],
        carrier: 'cli',
        configurationSource: 'native_tool',
        accountRef: undefined,
        mcpSupport: true,
        agentProvider: `plugin:${ref.pluginId}/${ref.contributionId}`,
        ...overrides,
      };
      catRegistry.register(id, config);
      const service = new RegisteredSessionAgentService({
        catId: id,
        ref,
        registry: nativeRegistry,
        metadata: { provider: config.clientId, model: config.defaultModel },
        resolveInstructions: async () => 'Synthetic registered Agent wiring instructions',
      });
      agentRegistry.register(id, service);
      t.after(() => service.releaseAll('fixture-close'));
      return installRegisteredFixtureCli({ root, origin, command: roles[id].command, lines });
    },
    async route(prompt) {
      router ??= new AgentRouter({
        agentRegistry,
        registry,
        messageStore,
        threadStore,
        sessionChainStore: new SessionChainStore(),
        transcriptWriter: new TranscriptWriter({ dataDir: join(root, 'transcripts') }),
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
      });
      const messages = await Array.fromAsync(router.route(userId, prompt, thread.id));
      assert.deepEqual(
        messages.filter(({ type }) => type === 'error').map(({ error }) => error),
        [],
      );
      return messages;
    },
  };
}

async function installRegisteredFixtureCli({ root, origin, command, lines }) {
  const windows = process.platform === 'win32';
  const launcher = join(root, windows ? `${command}.cmd` : command);
  const program = join(root, `${command}.js`);
  const receipt = join(root, `${command}-receipt.json`);
  await writeFile(
    launcher,
    windows ? `@node "%~dp0\\${command}.js" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`,
    { mode: 0o700 },
  );
  await writeFile(
    program,
    [
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs/promises');",
      "const { join } = require('node:path');",
      'const args = process.argv.slice(2);',
      'const arg = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;',
      'const send = (record) => process.stdout.write(JSON.stringify(record) + "\\n");',
      `const receipt = ${JSON.stringify(receipt)};`,
      `const origin = ${JSON.stringify(origin)};`,
      'const codexConfigParser = ' +
        JSON.stringify(new URL('../helpers/codex-launch-config.js', import.meta.url).href) +
        ';',
      'const run = async () => {',
      ...lines,
      '};',
      'void run().catch((error) => { console.error(error.name, error.message); process.exitCode = 1; });',
    ].join('\n'),
  );
  invalidateCliCommand(command);
  assert.equal(await realpath(resolveCliCommand(command)), await realpath(launcher));
  return async (signal) => {
    if (!signal) return JSON.parse(await readFile(receipt, 'utf8'));
    while (!signal.aborted) {
      const content = await readFile(receipt, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (content) return JSON.parse(content);
      await delay(20, undefined, { signal });
    }
    signal.throwIfAborted();
  };
}
