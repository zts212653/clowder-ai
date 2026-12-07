import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { queryUserRedisStatus } from './user-redis-status.mjs';

function startMockRedis(handler) {
  return new Promise((resolveServer, reject) => {
    const server = net.createServer((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('utf8');
        if (raw.includes('DBSIZE')) {
          socket.write(handler(raw));
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({ server, port: addr.port });
    });
  });
}

describe('scripts/user-redis-status.mjs (clowder-ai#521)', () => {
  const servers = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      await new Promise((r) => s.close(r));
    }
  });

  it('package.json invokes redis:user:status via node instead of ./scripts/*.sh', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['redis:user:status'], 'node ./scripts/user-redis-status.mjs');
  });

  it('reports running Redis metadata and exits 0', async () => {
    const { server, port } = await startMockRedis(() =>
      [
        '+PONG\r\n',
        '*2\r\n$3\r\ndir\r\n$14\r\nC:\\cat\\redis-u\r\n',
        '*2\r\n$10\r\ndbfilename\r\n$8\r\ndump.rdb\r\n',
        '*2\r\n$10\r\nappendonly\r\n$3\r\nyes\r\n',
        ':42\r\n',
      ].join(''),
    );
    servers.push(server);

    const res = await queryUserRedisStatus({
      USER_REDIS_PORT: String(port),
      USER_REDIS_PROFILE: 'custom',
      USER_REDIS_DATA_DIR: 'C:\\cat\\redis-u',
    });

    assert.equal(res.running, true);
    assert.equal(res.exitCode, 0);
    const out = res.lines.join('\n');
    assert.match(out, /\[user-redis\] running/);
    assert.match(out, /profile:\s+custom/);
    assert.match(out, new RegExp(`port:\\s+${port}`));
    assert.match(out, /dbsize:\s+42/);
    assert.match(out, /dbfilename:\s+dump\.rdb/);
    assert.match(out, /appendonly:\s+yes/);
  });

  it('reports stopped status and exits 1 when port is unreachable', async () => {
    const { server, port } = await startMockRedis(() => '');
    await new Promise((r) => server.close(r));

    const res = await queryUserRedisStatus(
      {
        USER_REDIS_PORT: String(port),
        USER_REDIS_DATA_DIR: '/tmp/test-redis-user',
      },
      { timeoutMs: 300 },
    );

    assert.equal(res.running, false);
    assert.equal(res.exitCode, 1);
    const out = res.lines.join('\n');
    assert.match(out, new RegExp(`\\[user-redis\\] stopped \\(port ${port}\\)`));
    assert.match(out, /\/tmp\/test-redis-user/);
  });

  it('authenticates via REDISCLI_AUTH against a password-protected Redis instance', async () => {
    const secret = 's3cr3t-pass';
    let seenRaw = '';
    const { server, port } = await startMockRedis((raw) => {
      seenRaw = raw;
      return [
        '+OK\r\n',
        '+PONG\r\n',
        '*2\r\n$3\r\ndir\r\n$14\r\nC:\\cat\\redis-u\r\n',
        '*2\r\n$10\r\ndbfilename\r\n$8\r\ndump.rdb\r\n',
        '*2\r\n$10\r\nappendonly\r\n$3\r\nyes\r\n',
        ':7\r\n',
      ].join('');
    });
    servers.push(server);

    const res = await queryUserRedisStatus({
      USER_REDIS_PORT: String(port),
      USER_REDIS_PROFILE: 'secure',
      REDISCLI_AUTH: secret,
    });

    assert.equal(res.running, true);
    assert.equal(res.exitCode, 0);
    assert.ok(seenRaw.includes(`*2\r\n$4\r\nAUTH\r\n$${secret.length}\r\n${secret}\r\n`));
    const out = res.lines.join('\n');
    assert.match(out, /\[user-redis\] running/);
    assert.match(out, /dbsize:\s+7/);
    assert.ok(!out.includes(secret), 'REDISCLI_AUTH value must never be echoed in status output');
  });

  it('distinguishes NOAUTH from stopped when Redis requires auth and REDISCLI_AUTH is unset', async () => {
    const { server, port } = await startMockRedis(() =>
      [
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
      ].join(''),
    );
    servers.push(server);

    const res = await queryUserRedisStatus({
      USER_REDIS_PORT: String(port),
      USER_REDIS_DATA_DIR: '/tmp/test-redis-auth',
    });

    assert.equal(res.running, false);
    assert.equal(res.authRequired, true);
    assert.equal(res.exitCode, 1);
    const out = res.lines.join('\n');
    assert.match(out, /authentication is required/);
    assert.doesNotMatch(out, /\[user-redis\] stopped/);
  });

  it('distinguishes AUTH failure from stopped when REDISCLI_AUTH is rejected', async () => {
    const wrongSecret = 'wrong-pass';
    const { server, port } = await startMockRedis(() =>
      [
        '-WRONGPASS invalid username-password pair\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
        '-NOAUTH Authentication required.\r\n',
      ].join(''),
    );
    servers.push(server);

    const res = await queryUserRedisStatus({
      USER_REDIS_PORT: String(port),
      REDISCLI_AUTH: wrongSecret,
    });

    assert.equal(res.running, false);
    assert.equal(res.authError, true);
    assert.equal(res.exitCode, 1);
    const out = res.lines.join('\n');
    assert.match(out, /authentication failed/);
    assert.doesNotMatch(out, /\[user-redis\] stopped/);
    assert.ok(!out.includes(wrongSecret), 'REDISCLI_AUTH value must never be echoed in error output');
  });

  it('rejects invalid USER_REDIS_PORT cleanly with exit 1', async () => {
    const res = await queryUserRedisStatus({ USER_REDIS_PORT: 'not-a-port' });
    assert.equal(res.running, false);
    assert.equal(res.exitCode, 1);
    assert.match(res.lines[0], /invalid USER_REDIS_PORT/);
  });
});
