const net = require('node:net');

const recoveryFlag = '--clowder-recovery-ports=';
const keys = ['frontendPort', 'apiPort', 'redisPort'];
const reserved = [3001, 3002, 3003, 3004, 6398, 6399];

function withRecoveryPorts(runtime, argv) {
  const flags = argv.filter((arg) => arg.startsWith(recoveryFlag));
  if (flags.length > 1) throw new Error('Duplicate desktop recovery ports');
  const [flag] = flags;
  if (!flag) return runtime;
  const overrides = {};
  for (const pair of flag.slice(recoveryFlag.length).split(',')) {
    const match = /^(frontendPort|apiPort|redisPort):(\d{4,5})$/.exec(pair);
    const value = Number(match?.[2]);
    if (!match || match[1] in overrides || value < 1024 || value > 65535 || reserved.includes(value))
      throw new Error('Invalid desktop recovery port');
    overrides[match[1]] = value;
  }
  const next = { ...runtime, ...overrides, redirected: true };
  const labels = { frontendPort: 'Web', apiPort: 'API', redisPort: 'Redis' };
  next.portRecoveryNotice =
    '本次启动已更换端口：' +
    Object.entries(overrides)
      .map(([key, port]) => `${labels[key]} ${runtime[key]} → ${port}`)
      .join('、');
  if (overrides.redisPort) next.requireOwnedRedis = true;
  if (new Set(keys.map((key) => next[key])).size !== keys.length)
    throw new Error('Desktop recovery ports must be distinct');
  return next;
}

async function freeLoopbackPort() {
  const servers = [];
  const listen = (host, port) =>
    new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen({ host, port, exclusive: true }, () => {
        servers.push(server);
        resolve(server.address().port);
      });
    });
  try {
    const port = await listen('127.0.0.1', 0);
    await listen('::1', port).catch((error) => {
      if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
    });
    return port;
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

async function chooseRecoveryPorts(runtime, conflicts, allocate = freeLoopbackPort) {
  const occupied = new Set([...reserved, ...keys.map((key) => runtime[key])]);
  const result = {};
  for (const key of new Set(conflicts)) {
    if (!keys.includes(key)) throw new Error('Unknown desktop service');
    for (let n = 0; n < 20; n++) {
      let port;
      try {
        port = await allocate();
      } catch (error) {
        if (error.code === 'EADDRINUSE') continue;
        throw error;
      }
      if (!Number.isInteger(port) || occupied.has(port)) continue;
      result[key] = port;
      occupied.add(port);
      break;
    }
    if (!result[key]) throw new Error('未找到可用的本机端口。');
  }
  return result;
}

async function recoverPortArguments(runtime, conflicts, argv) {
  const next = await chooseRecoveryPorts(runtime, conflicts);
  const previous = argv.find((a) => a.startsWith(recoveryFlag));
  const retained = previous
    ? Object.fromEntries(
        previous
          .slice(recoveryFlag.length)
          .split(',')
          .map((pair) => pair.split(':')),
      )
    : {};
  const flag = Object.entries({ ...retained, ...next })
    .map(([key, port]) => `${key}:${port}`)
    .join(',');
  return [...argv.filter((arg) => !arg.startsWith(recoveryFlag)), recoveryFlag + flag];
}

// A password-protected or silent listener may own this installation's data directory.
// Only an identifiable different protocol is eligible for a replacement Redis.
function probeRedisListener(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const finish = (kind) => {
      socket.destroy();
      resolve(kind);
    };
    let reply = '';
    socket.setTimeout(1000);
    socket.once('connect', () => socket.write('PING\r\n'));
    socket.on('data', (bytes) => {
      reply += bytes.toString('ascii').slice(0, 128);
      if (!reply.includes('\n') && reply.length < 128) return;
      if (/^\+PONG\r?\n/.test(reply)) finish('redis');
      else finish(/^HTTP\/1\.[01] \d{3}\b/.test(reply) ? 'other' : 'unknown');
    });
    socket.once('error', () => finish('unknown'));
    socket.once('timeout', () => finish('unknown'));
    socket.once('close', () => resolve('unknown'));
  });
}
module.exports = { chooseRecoveryPorts, recoverPortArguments, withRecoveryPorts, probeRedisListener };
