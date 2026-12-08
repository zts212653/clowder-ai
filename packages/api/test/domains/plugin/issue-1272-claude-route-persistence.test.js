import assert from 'node:assert/strict';
import { realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from '../../helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const CAT = 'opus';

async function createClaudeEventService(t) {
  t.after(isolateAccountAuthEnvironment());
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.ok(registry.has(ref));
  const frames = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1272-route' } } },
    {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: 'ignored' },
      },
    },
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '持久化正文。' } },
    },
    {
      type: 'assistant',
      message: { id: 'msg-1272-route', content: [{ type: 'thinking', thinking: 'private' }] },
    },
    { type: 'assistant', message: { id: 'msg-1272-route', content: [{ type: 'text', text: '持久化正文。' }] } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    {
      type: 'result',
      subtype: 'success',
      usage: { cache_creation: { ephemeral_1h_input_tokens: 70, ephemeral_5m_input_tokens: 0 } },
    },
  ];
  const windows = process.platform === 'win32';
  const cli = join(projectRoot, windows ? 'claude.cmd' : 'claude');
  const script = join(projectRoot, windows ? 'fixture-claude.js' : 'claude');
  if (windows) await writeFile(cli, '@node "%~dp0\\fixture-claude.js" %*\r\n');
  await writeFile(
    script,
    [
      '#!/usr/bin/env node',
      "const sessionId = process.argv[process.argv.indexOf('--session-id') + 1];",
      "const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');",
      "process.stdin.on('end', () => {",
      "  send({ type: 'system', subtype: 'init', session_id: sessionId });",
      `  ${JSON.stringify(frames)}.forEach(send);`,
      '});',
      'process.stdin.resume();',
    ].join('\n'),
    { mode: 0o700 },
  );
  const oldPath = process.env.PATH;
  process.env.PATH = projectRoot + delimiter + (oldPath ?? '');
  invalidateCliCommand('claude');
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    invalidateCliCommand('claude');
  });
  assert.equal(await realpath(resolveCliCommand('claude')), await realpath(cli));
  const model = 'claude-sonnet-4-6';
  const service = new RegisteredSessionAgentService({
    catId: CAT,
    ref,
    registry,
    metadata: { provider: 'anthropic', model },
    resolveInstructions: async () => 'fixture instructions',
  });
  t.after(() => service.releaseAll('fixture-close'));
  return {
    invoke(prompt, options) {
      return service.invoke(prompt, {
        ...options,
        hostSessionId: 'fixture-1272-session',
        workingDirectory: projectRoot,
        // The route fixture has no callback server.
        callbackEnv: undefined,
        executionAccountProjectRoot: projectRoot,
        executionPreferences: { clientId: 'anthropic', carrier: 'cli', model, nativeAuthentication: true },
        async beforeProviderLaunch({ message }) {
          assert.match(message.body, /排查重复回复/);
        },
      });
    },
  };
}

function createMockDeps(service, appendCalls) {
  let messageSeq = 0;
  const storedById = new Map();
  return {
    services: { [CAT]: service },
    invocationDeps: {
      registry: {
        create: () => ({ invocationId: 'inv-1272-claude', callbackToken: 'tok-1272-claude' }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => null,
        getOrCreate: async () => ({}),
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    },
    messageStore: {
      append: async (input) => {
        const stored = { id: `msg-${++messageSeq}`, ...input, threadId: input.threadId ?? 'thread-1272' };
        appendCalls.push(input);
        storedById.set(stored.id, stored);
        return stored;
      },
      getById: async (id) => storedById.get(id) ?? null,
      getRecent: () => [],
      getMentionsFor: () => [],
      getRecentMentionsFor: () => [],
    },
  };
}

test('#1272: Claude live final text and refreshed persisted message contain one streamed body', async (t) => {
  const { routeSerial } = await import('../../../dist/domains/cats/services/agents/routing/route-serial.js');
  const appendCalls = [];
  const deps = createMockDeps(await createClaudeEventService(t), appendCalls);

  const yielded = [];
  for await (const msg of routeSerial(deps, [CAT], '排查重复回复', 'user-1272', 'thread-1272')) {
    yielded.push(msg);
  }

  assert.equal(appendCalls.length, 1, 'route persists one cat message');
  assert.equal(appendCalls[0].content, '持久化正文。');

  const liveText = yielded
    .filter((msg) => msg.type === 'text' && msg.catId === CAT)
    .map((msg) => msg.content)
    .join('');
  assert.equal(liveText, '持久化正文。', 'live accumulated text contains no final-snapshot replay');

  const refreshed = await deps.messageStore.getById('msg-1');
  assert.equal(refreshed?.content, '持久化正文。', 'F5/read path returns the persisted Worker output');
});
