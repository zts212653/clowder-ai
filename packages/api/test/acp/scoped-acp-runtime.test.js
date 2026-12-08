import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScopedAcpGrant } from '../../dist/domains/plugin/declared/agent-adapter/launch/agent-scoped-acp-runtime.js';

const sessionId = 'native-member';
const hostSessionId = 'host-scope';

test(
  'scoped ACP opens one supervised native session and authorizes only its issued tools',
  { timeout: 25_000 },
  async (t) => {
    await using directory = await mkdtempDisposable(join(tmpdir(), 'scoped-acp-runtime-'));
    const previousDataDir = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = join(directory.path, 'data');
    t.after(() => {
      if (previousDataDir === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousDataDir;
    });
    const script = join(directory.path, 'provider.mjs');
    const log = join(directory.path, 'wire.jsonl');
    await writeFile(
      script,
      `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
    let activeId;
    const workspace = process.cwd();
    createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, line + '\\n');
      const reply = (result) => send({ id: request.id, result });
      if (request.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (request.method === 'session/new') reply({ sessionId: ${JSON.stringify(sessionId)}, cwd: workspace });
      else if (request.method === 'session/set_model') reply({});
      else if (request.method === 'session/prompt') {
        activeId = request.id;
        for (const [id, title] of [['ok', 'mcp__issued__read_note'], ['foreign', 'mcp__foreign__write_note']]) {
          send({ id, method: 'session/request_permission', params: {
            sessionId: ${JSON.stringify(sessionId)}, toolCall: { title },
            options: [{ kind: 'allow_once', optionId: 'allowed' }],
          } });
        }
      } else if (request.id === 'foreign') {
        send({ method: 'session/update', params: {
          sessionId: ${JSON.stringify(sessionId)},
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'scoped fixture reply' } },
        } });
        send({ id: activeId, result: { stopReason: 'end_turn' } });
      }
    });
  `,
    );
    const life = new AbortController();
    t.after(() => life.abort());
    const grant = createScopedAcpGrant(life.signal);
    const requests = [];
    let disposed = 0;
    let current = true;
    const scope = {
      sessionId: hostSessionId,
      cwd: directory.path,
      instructions: 'Frozen identity',
      hostOptions: {
        pluginNativeLaunch: {},
        toolExecutionPolicy: { mode: 'plugin_native' },
        async beforeProviderLaunch(request) {
          requests.push(request);
        },
        async prepareScopedAcpLaunch() {
          return {
            command: process.execPath,
            args: [script],
            cwd: directory.path,
            env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
            model: 'model',
            modelAlias: 'native-model',
            provider: 'fixture',
            instructionDelivery: 'fixture_native_system',
            allowedToolPrefix: 'mcp__issued__',
            source: { directory: directory.path, files: [] },
            async assertCurrent(signal) {
              signal.throwIfAborted();
              if (!current) throw new Error('scoped source changed');
            },
            async dispose() {
              disposed++;
            },
          };
        },
      },
    };
    const opening = grant('openSession', scope).acp;
    const opened = await opening.open({ hostSessionId }, life.signal);
    assert.equal(opened.ok, true);
    assert.equal(opened.nativeSessionId, sessionId);
    try {
      const runtime = grant('startTurn', { ...scope, nativeSessionId: sessionId, prompt: 'User text' }).acp;
      await assert.rejects(
        runtime.prompt({ hostSessionId, prompt: 'foreign prompt' }, life.signal),
        /scoped ACP turn changed/,
      );
      const result = await Array.fromAsync(await runtime.prompt({ hostSessionId, prompt: 'User text' }, life.signal));
      assert.equal(result.find((frame) => frame.kind === 'update')?.update.update.content.text, 'scoped fixture reply');
      assert.equal(result.at(-1).stopReason, 'end_turn');
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].message, { body: 'User text' });
      assert.equal(requests[0].nativeInstructions[0].body, 'Frozen identity');
      await assert.rejects(
        runtime.prompt({ hostSessionId, prompt: 'User text' }, life.signal),
        /scoped ACP turn changed/,
      );
    } finally {
      await grant('release', scope).acp.release(hostSessionId);
    }
    assert.equal(disposed, 1);
    const wire = (await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(
      wire.filter(({ method }) => method).map(({ method }) => method),
      ['initialize', 'session/new', 'session/set_model', 'session/prompt'],
    );
    assert.deepEqual(wire.find(({ id }) => id === 'ok').result, {
      outcome: { outcome: 'selected', optionId: 'allowed' },
    });
    assert.deepEqual(wire.find(({ id }) => id === 'foreign').result, { outcome: { outcome: 'cancelled' } });
    current = false;
    await assert.rejects(opening.open({ hostSessionId }, life.signal), /scoped source changed/);
    assert.equal(disposed, 2);
    assert.deepEqual((await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse), wire);
  },
);
