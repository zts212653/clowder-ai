import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AcpAgentService } from '../../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpHttpStreamClient } from '../../../dist/domains/cats/services/agents/providers/acp/AcpHttpStreamClient.js';

function fixture(t, transport) {
  const ee = new EventEmitter();
  const child = {
    pid: 24109,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      this.killed = true;
      this.stdout.end();
      this.stderr.end();
      ee.emit('exit', 0, null);
      return true;
    },
    on: ee.on.bind(ee),
    once: ee.once.bind(ee),
    removeListener: ee.removeListener.bind(ee),
  };
  const requests = [];
  let mode = 'accepted';
  function replies(request) {
    requests.push(request);
    const { id, method } = request;
    const response = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return [response({ protocolVersion: 1, agentCapabilities: {} })];
    if (method === 'session/new') return [response({ sessionId: 'owned-session' })];
    if (method !== 'session/prompt') return [];
    if (mode === 'refused') {
      return [{ jsonrpc: '2.0', id, error: { code: -32000, message: 'Fixture rejected the prompt' } }];
    }
    return [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: request.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } },
        },
      },
      response({ stopReason: 'end_turn' }),
    ];
  }
  const config = { command: 'fixture-acp', args: [], cwd: process.cwd(), spawnFn: () => child };
  let client;
  if (transport === 'stdio') {
    child.stdin.on('data', (chunk) => {
      for (const row of chunk.toString().trim().split('\n')) {
        const frames = replies(JSON.parse(row));
        setImmediate(() => {
          for (const frame of frames) child.stdout.write(`${JSON.stringify(frame)}\n`);
        });
      }
    });
    client = new AcpClient(config);
  } else {
    t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
      const frames = replies(JSON.parse(body));
      return new Response(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
    });
    client = new AcpHttpStreamClient({
      ...config,
      spawnFn: () => {
        setImmediate(() => child.stdout.write('Listening on port 51777\n'));
        return child;
      },
    });
  }
  t.after(() => client.close());
  return {
    client,
    requests,
    rejectPrompt: () => {
      mode = 'refused';
    },
  };
}

for (const transport of ['stdio', 'httpstream']) {
  test(`${transport} uses exactly the framed prompt for preflight and emits only the matching receipt`, async (t) => {
    const { client, requests } = fixture(t, transport);
    await client.initialize();
    const service = new AcpAgentService({
      catId: 'fixture-cat',
      providerName: 'fixture-acp',
      projectRoot: process.cwd(),
      poolKey: { providerProfile: 'fixture', projectPath: process.cwd() },
      pool: {
        async acquire() {
          return { client, release() {} };
        },
      },
      mcpSupport: false,
    });
    const lifecycle = [];
    const generation = { requestGenerationId: 'gen-1', generationOrdinal: 1, sessionId: 'owned-session' };
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const output = Array.fromAsync(
      service.invoke('  exact body\r\nlast line ', {
        systemPrompt: 'native identity prefix',
        async beforeProviderLaunch(request) {
          lifecycle.push(['prepared', request.message.body]);
          started.resolve();
          await resume.promise;
          return generation;
        },
        async onProviderInputDelivered(receipt) {
          const wire = requests.find(({ method }) => method === 'session/prompt');
          assert.ok(wire);
          assert.equal(receipt.deliveryId, `acp_prompt:${wire.id}`);
          assert.equal(receipt.body, wire.params.prompt[0].text);
          assert.equal(receipt.request, generation);
          lifecycle.push(['accepted', receipt.body]);
        },
      }),
    );
    await Promise.race([started.promise, output.then(() => assert.fail('provider launch preflight was skipped'))]);
    assert.ok(requests.some(({ method }) => method === 'session/new'));
    assert.ok(!requests.some(({ method }) => method === 'session/prompt'));
    const expected = 'native identity prefix\n\n  exact body\r\nlast line ';
    assert.deepEqual(lifecycle, [['prepared', expected]]);
    resume.resolve();
    assert.ok((await output).some(({ type }) => type === 'text'));
    assert.deepEqual(lifecycle, [
      ['prepared', expected],
      ['accepted', expected],
    ]);
  });

  test(`${transport} rejects failed, cancelled and unsendable prompts without false receipts`, async (t) => {
    const { client, requests, rejectPrompt } = fixture(t, transport);
    await client.initialize();
    const controller = new AbortController();
    const prepared = [];
    const accepted = [];
    let sends = 0;
    const report = {
      async beforeSend(body) {
        prepared.push(body);
      },
      onSend() {
        sends++;
      },
      onAccepted(id) {
        accepted.push(id);
      },
    };
    await assert.rejects(
      client
        .promptStream('owned-session', 'cancelled body', {
          ...report,
          signal: controller.signal,
          async beforeSend(body) {
            prepared.push(body);
            controller.abort(new DOMException('Invocation withdrawn', 'AbortError'));
          },
        })
        .next(),
      { name: 'AbortError' },
    );
    assert.equal(sends, 0);
    assert.equal(requests.filter(({ method }) => method === 'session/prompt').length, 0);
    assert.deepEqual(accepted, []);

    rejectPrompt();
    await assert.rejects(client.promptStream('owned-session', 'refused body', report).next(), /Fixture rejected/);
    assert.equal(sends, 1);
    assert.equal(requests.filter(({ method }) => method === 'session/prompt').length, 1);
    assert.deepEqual(accepted, []);

    await client.close();
    await assert.rejects(
      client.promptStream('owned-session', 'unreachable body', report).next(),
      /not writable|not ready/,
    );
    assert.deepEqual(prepared, ['cancelled body', 'refused body']);
    assert.equal(sends, 1);
    assert.deepEqual(accepted, []);
  });
}
