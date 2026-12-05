import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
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
const { AcpHttpStreamClient } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpHttpStreamClient.js'
);
const { logger } = await import('../../dist/infrastructure/logger.js');

for (const [transport, Client] of [
  ['stdio', AcpClient],
  ['httpstream', AcpHttpStreamClient],
]) {
  test(`${transport} logs and signals capacity without exposing a credential split across stderr chunks`, async (t) => {
    const prefix = `synthetic-value-${transport}-`;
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
    const reply = ({ id }) => `${JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } })}\n`;
    if (transport === 'stdio') {
      child.stdin.on('data', (chunk) => child.stdout.write(reply(JSON.parse(chunk.toString()))));
    } else {
      const server = createServer(async (request, response) => {
        const body = (await Array.fromAsync(request)).join('');
        response.end(reply(JSON.parse(body)));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => server.close());
      child.stdout.write(`Listening on port ${server.address().port}\n`);
    }
    const client = new Client({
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
    const signals = [];
    client.onCapacity((signal) => signals.push(signal));
    child.stderr.write(`No capacity available for ${transport}: ${prefix}`);
    child.stderr.write('private-end\n');

    const utf8 = Buffer.from(`MODEL_CAPACITY_EXHAUSTED: ${structuredSecret}\n`);
    const split = utf8.indexOf(Buffer.from('猫')) + 1;
    child.stderr.write(utf8.subarray(0, split));
    child.stderr.write(utf8.subarray(split));
    child.stderr.write(`key diagnostic: ${privateKeyBody}\n`);

    assert.equal(signals.length, 2);
    assert.match(signals[0].message, /No capacity available/);
    assert.doesNotMatch(signals[0].message, new RegExp(prefix));
    assert.match(signals[1].message, /MODEL_CAPACITY_EXHAUSTED/);
    assert.doesNotMatch(signals[1].message, /private-suffix/);
    assert.equal(client.recentCapacitySignal, signals[1]);
    const log = logs.join('');
    assert.ok(log.includes(`No capacity available for ${transport}:`));
    assert.ok(!log.includes(prefix));
    assert.ok(!log.includes('private-end'));
    assert.ok(!log.includes('private-suffix'));
    assert.ok(!log.includes(privateKeyBody));
  });
}
