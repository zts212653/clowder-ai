import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { symbols } from 'pino';

const logDir = mkdtempSync(join(tmpdir(), 'acp-stderr-test-'));
process.env.LOG_DIR = logDir;
process.env.LOG_LEVEL = 'warn';
process.env.NODE_ENV = 'test';
after(() => {
  rmSync(join(logDir, 'api.log'), { force: true });
  rmdirSync(logDir);
});

const { AcpClient } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpClient.js');
const { logger } = await import('../../dist/infrastructure/logger.js');
const logFile = logger[symbols.streamSym].streams.find(({ stream }) => stream.fd !== 1).stream;
if (logFile.fd < 0) await once(logFile, 'ready');

test(`stdio logs and signals capacity without exposing a credential split across stderr chunks`, async (t) => {
  const prefix = `synthetic-value-stdio-`;
  const secret = `${prefix}private-end`;
  const structuredSecret = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:private-suffix-猫';
  const privateKeyBody = 'synthetic-private-key-body-0123456789';
  const logs = [];
  t.mock.method(logger[symbols.streamSym], 'write', (line) => logs.push(line));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      this.stdout.end();
      this.stderr.end();
      this.emit('exit', 0, null);
      return true;
    },
  });
  const pendingPrompt = Promise.withResolvers();
  const reply = (id, result) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  child.stdin.on('data', (chunk) => {
    const { id, method } = JSON.parse(chunk.toString());
    if (method === 'session/prompt') pendingPrompt.resolve(id);
    else reply(id, { protocolVersion: 1 });
  });
  const client = new AcpClient({
    command: 'fixture',
    args: [],
    cwd: logDir,
    spawnFn: () => child,
    preparedEnv: {
      OPENAI_API_KEY: secret,
      ANTHROPIC_API_KEY: structuredSecret,
      FIXTURE_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\r\n${privateKeyBody}\r\n-----END PRIVATE KEY-----`,
    },
  });
  t.after(() => client.close());
  await client.initialize();
  const frames = Array.fromAsync(client.promptStream('fixture', 'hello'));
  const requestId = await pendingPrompt.promise;
  child.stderr.write(`No capacity available for stdio: ${prefix}`);
  child.stderr.write('private-end\n');

  const utf8 = Buffer.from(`MODEL_CAPACITY_EXHAUSTED: ${structuredSecret}\n`);
  const split = utf8.indexOf(Buffer.from('猫')) + 1;
  child.stderr.write(utf8.subarray(0, split));
  child.stderr.write(utf8.subarray(split));
  child.stderr.write(`key diagnostic: ${privateKeyBody}\n`);

  reply(requestId, { stopReason: 'end_turn' });
  const signals = (await frames).map(({ update }) => update);
  assert.deepEqual(
    signals.map(({ sessionUpdate }) => sessionUpdate),
    ['provider_capacity_signal', 'provider_capacity_signal'],
  );
  assert.ok(signals.every(({ timestamp }) => timestamp > 0));
  assert.match(signals[0].message, /No capacity available/);
  assert.doesNotMatch(signals[0].message, new RegExp(prefix));
  assert.match(signals[1].message, /MODEL_CAPACITY_EXHAUSTED/);
  assert.doesNotMatch(signals[1].message, /private-suffix/);
  const log = logs.join('');
  assert.ok(log.includes(`No capacity available for stdio:`));
  assert.ok(!log.includes(prefix));
  assert.ok(!log.includes('private-end'));
  assert.ok(!log.includes('private-suffix'));
  assert.ok(!log.includes(privateKeyBody));
});
