import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { promisify } from 'node:util';
import { projectAgentAdapterPorts } from '../../src/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { agentAdapterEventSchema } from '../../src/domains/plugin/declared/agent-adapter/agent-adapter-session-wire.js';
import { executionFixture } from '../helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

async function verifyMeteredTurn(t: TestContext, unexpectedMcp: boolean) {
  const { declaration, admission } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  assert.equal(declaration.capabilities.memoryCuration, true);
  const f = await executionFixture(t, '// placeholder', { manifest: admission.packageRecord.manifest });
  const archive = join(
    import.meta.dirname,
    '../../src/domains/plugin/bundled-packages/official.agent-codex',
    admission.packageRecord.version,
    'package.tgz',
  );
  const digest = createHash('sha512')
    .update(await readFile(archive))
    .digest('base64');
  assert.equal(`sha512-${digest}`, admission.instance.packageDigest);
  await promisify(execFile)('tar', ['-xf', archive, '-C', f.root, '--strip-components', '1'], { windowsHide: true });
  const { packageDigest, provenance } = admission.packageRecord;
  await f.runtime.start('instance', { ...f.record, packageDigest, provenance });

  const cwd = f.root;
  const sessionId = 'luna-request';
  const threadId = 'e91ef225-2806-4243-a769-000000000021';
  const turnId = 'luna-native-turn';
  const output = new PassThrough();
  const stderr = new PassThrough();
  const exit = new PassThrough({ objectMode: true });
  const requests: string[] = [];
  const thread = { id: threadId, cwd, modelProvider: 'openai' };
  const send = (value: unknown) => output.write(`${JSON.stringify(value)}\n`);
  function usage(turn: string, total: number[], last: number[]) {
    const tokenCounts = ([inputTokens, outputTokens, cachedInputTokens]: number[]) => ({
      inputTokens,
      outputTokens,
      cachedInputTokens,
    });
    send({
      method: 'thread/tokenUsage/updated',
      params: { threadId, turnId: turn, tokenUsage: { total: tokenCounts(total), last: tokenCounts(last) } },
    });
  }
  async function close() {
    if (output.writableEnded) return;
    output.end();
    stderr.end();
    exit.end({ code: 0, signal: null });
  }
  t.after(close);

  const signal = new AbortController().signal;
  const ports = projectAgentAdapterPorts(declaration, 'openSession', signal, {
    async openProcess(request) {
      assert.deepEqual(request, { hostSessionId: sessionId, args: ['app-server'] });
      return {
        stdout: output[Symbol.asyncIterator](),
        stderr: stderr[Symbol.asyncIterator](),
        exit: exit[Symbol.asyncIterator](),
        endInput: close,
        terminate: close,
        async write(bytes) {
          const request = JSON.parse(Buffer.from(bytes).toString());
          requests.push(request.method);
          const reply = (result: unknown) => send({ id: request.id, result });
          switch (request.method) {
            case 'initialize':
              reply({ userAgent: 'clowder-ai/0.173.0 (fixture; x86_64)' });
              break;
            case 'initialized':
              break;
            case 'account/read':
              reply({
                userId: 'fixture',
                account: { type: 'chatgpt' },
                workspaceRouting: { chatgptAccountId: 'fixture' },
              });
              break;
            case 'thread/read':
            case 'thread/resume':
              assert.equal(request.params.threadId, threadId);
              if (request.method === 'thread/resume') {
                assert.equal(request.params.sandbox, 'read-only');
                assert.equal(request.params.approvalPolicy, 'never');
              }
              reply({ thread, model: 'fixture-model' });
              break;
            case 'mcpServerStatus/list':
              assert.equal(request.params.threadId, threadId);
              reply({ data: unexpectedMcp ? [{ name: 'ambient', tools: { read: {} } }] : [], nextCursor: null });
              break;
            case 'turn/start':
              assert.equal(request.params.threadId, threadId);
              assert.equal(request.params.input[0].text, 'recall this synthetic source');
              reply({ turn: { id: turnId, status: 'inProgress' } });
              usage('some-other-turn', [900, 900, 900], [600, 600, 600]);
              usage(turnId, [500, 200, 120], [7, 2, 1]);
              usage(turnId, [505, 203, 122], [5, 3, 2]);
              usage(turnId, [493, 199, 119], [0, 0, 0]);
              send({
                method: 'item/agentMessage/delta',
                params: { threadId, turnId, itemId: 'text', delta: 'selected source' },
              });
              send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
              break;
            default:
              assert.fail(`Unexpected RPC ${request.method}`);
          }
        },
      };
    },
    async authorizeAccount(proof) {
      return /^[a-f0-9]{64}$/u.test(proof);
    },
  });
  const open = await f.runtime.invoke(
    'instance',
    'codex-app-server.openSession',
    {
      sessionId,
      cwd,
      model: 'fixture-model',
      instructions: 'Summarize and recall without tools',
      resume: { nativeSessionId: threadId, onUnavailable: 'fail' },
      mcpPolicy: [],
      nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' },
    },
    { signal, nativeRuntime: ports },
  );
  assert.deepEqual(open, { ok: true, binding: { state: 'bound', nativeSessionId: threadId } });
  const stream = await f.runtime.invoke(
    'instance',
    'codex-app-server.startTurn',
    { sessionId, invocationId: sessionId, prompt: 'recall this synthetic source' },
    { signal },
  );
  const events = (await Array.fromAsync(stream)).map((raw) => agentAdapterEventSchema.parse(raw));
  await f.runtime.invoke('instance', 'codex-app-server.release', { sessionId }, { signal });

  if (unexpectedMcp) {
    assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed', errorCode: 'codex_mcp_inventory_mismatch' });
    assert.equal(requests.includes('turn/start'), false);
    return;
  }
  assert.deepEqual(requests.slice(-2), ['mcpServerStatus/list', 'turn/start']);
  assert.deepEqual(
    events.filter((event) => event.type === 'output').map(({ text }) => text),
    ['selected source'],
  );
  assert.deepEqual(events.at(-1), {
    type: 'done',
    outcome: 'completed',
    messageUsage: {
      inputTokens: 12,
      outputTokens: 5,
      cacheReadTokens: 3,
      lastTurnInputTokens: 5,
      contextUsedTokens: 5,
    },
  });
}

test('the read-only archived Codex turn reports its own usage across a saved Luna resume', (t) =>
  verifyMeteredTurn(t, false));
test('the read-only archived Codex turn rejects ambient MCP before Luna dispatches', (t) => verifyMeteredTurn(t, true));
