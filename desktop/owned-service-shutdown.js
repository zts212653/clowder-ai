const net = require('node:net');
const { compareRedisDirectory, verifySpawnedListenerOwnership } = require('./redis-listener-ownership');

const REDIS_STOP_TIMEOUT_MS = 10_000;

// An IPC message on the handle created at spawn can invoke the application's normal
// SIGTERM cleanup even on Windows, where child.kill('SIGTERM') ends Node immediately.
function listenForDesktopStop() {
  const startupId = process.env.CAT_CAFE_DESKTOP_STARTUP_ID;
  if (!startupId || !process.send) return;
  process.on('message', (message) => {
    if (message?.type === 'desktop:stop' && message.startupId === startupId) process.emit('SIGTERM', 'SIGTERM');
  });
  process.channel.unref();
}

/**
 * Decode one RESP value from a buffered reply. Only the shapes Redis uses for CONFIG GET
 * and the closing SHUTDOWN are decoded; anything unrecognized resolves to an error marker
 * so a non-Redis listener can never be mistaken for the owned instance.
 */
function readRespValue(buffer) {
  if (buffer.length === 0) return;
  const tag = String.fromCharCode(buffer[0]);
  const lineEnd = buffer.indexOf('\r\n');
  if (lineEnd < 0) return;
  const line = buffer.subarray(1, lineEnd).toString('utf8');
  if (tag === '+') return { value: line, length: lineEnd + 2 };
  if (tag === '-') return { value: { error: line }, length: lineEnd + 2 };
  if (tag === ':') return { value: Number(line), length: lineEnd + 2 };
  if (tag === '$') {
    const size = Number(line);
    if (size < 0) return { value: null, length: lineEnd + 2 };
    const start = lineEnd + 2;
    if (buffer.length < start + size + 2) return;
    return { value: buffer.subarray(start, start + size).toString('utf8'), length: start + size + 2 };
  }
  if (tag === '*') {
    const count = Number(line);
    if (count < 0) return { value: null, length: lineEnd + 2 };
    let offset = lineEnd + 2;
    const values = [];
    for (let index = 0; index < count; index += 1) {
      const item = readRespValue(buffer.subarray(offset));
      if (!item) return;
      values.push(item.value);
      offset += item.length;
    }
    return { value: values, length: offset };
  }
  return { value: { error: 'unrecognized reply' }, length: buffer.length };
}

/** `CONFIG GET` returns a flat [name, value, ...] array; anything else is unavailable. */
function configValue(reply, field) {
  if (!Array.isArray(reply)) return undefined;
  for (let index = 0; index + 1 < reply.length; index += 2) {
    if (String(reply[index]).toLowerCase() === field) return String(reply[index + 1] ?? '');
  }
  return undefined;
}

function createRedisChannel(socket) {
  let buffer = Buffer.alloc(0);
  let pending = null;
  const settle = (outcome) => {
    const entry = pending;
    pending = null;
    if (!entry) return;
    if (outcome.error) entry.reject(outcome.error);
    else entry.resolve(outcome.value);
  };
  const drain = () => {
    while (pending) {
      const parsed = readRespValue(buffer);
      if (!parsed) return;
      buffer = buffer.subarray(parsed.length);
      settle({ value: parsed.value });
    }
  };
  const fail = (error) => settle({ error });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.once('error', fail);
  socket.once('close', () => fail(new Error('Owned Redis shutdown channel closed')));
  socket.once('timeout', () => {
    // Destroying with an error makes the close event report a failed shutdown instead of a
    // clean one, so a listener that never acknowledges cannot be recorded as stopped.
    const error = new Error('Owned Redis shutdown timed out');
    fail(error);
    socket.destroy(error);
  });
  return {
    command(text) {
      if (pending) return Promise.reject(new Error('Owned Redis shutdown channel is busy'));
      const answer = new Promise((resolve, reject) => {
        pending = { resolve, reject };
      });
      socket.write(text);
      drain();
      return answer;
    },
  };
}

/**
 * Stop a Redis instance this desktop spawned. `CONFIG GET syslog-ident` is asked first on
 * the very connection that sends SHUTDOWN SAVE, so an unrelated listener receives no stop.
 *
 * Old Redis builds do not implement that parameter (error, empty or unknown reply). For
 * them the owned child is proven by `CONFIG GET dir` plus the OS listener table and the
 * child's spawn tree; if either check cannot be satisfied nothing is sent, so a foreign
 * listener is never shut down.
 */
async function stopOwnedRedis({ child, startupId, redisPort, options }) {
  const {
    expectedDataDir,
    childExecutable,
    verifyListenerOwnership = verifySpawnedListenerOwnership,
    timeoutMs = REDIS_STOP_TIMEOUT_MS,
  } = options || {};
  const socket = net.createConnection({ host: '127.0.0.1', port: redisPort });
  socket.setTimeout(timeoutMs);
  const channel = createRedisChannel(socket);
  // Redis closes this connection once the shutdown is flushed, and a reset straight after
  // the request is not a failed request (the caller confirms the child exit). Silence is
  // still a failure, so the deadline is explicit rather than the idle socket timer.
  const shutdown = () =>
    new Promise((resolve, reject) => {
      if (socket.destroyed) return reject(new Error('Owned Redis shutdown channel closed'));
      const timer = setTimeout(() => reject(new Error('Owned Redis shutdown timed out')), timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.once('close', done);
      socket.once('error', done);
      socket.write('SHUTDOWN SAVE\r\n');
    });
  try {
    const marker = await channel.command('CONFIG GET syslog-ident\r\n');
    const markerValue = configValue(marker, 'syslog-ident');
    if (markerValue === startupId) return await shutdown();
    if (markerValue) throw new Error('Redis identity does not match the owned child');
    // Capability-limited marker: fall back to the data directory plus process evidence.
    if (!expectedDataDir)
      throw new Error('Redis ownership could not be verified; refusing to stop an unverified listener');
    const directory = await channel.command('CONFIG GET dir\r\n');
    const directoryValue = configValue(directory, 'dir');
    if (!directoryValue || compareRedisDirectory(directoryValue, expectedDataDir) !== 'same')
      throw new Error('Redis ownership could not be verified; refusing to stop an unverified listener');
    const evidence = await verifyListenerOwnership({
      port: redisPort,
      childPid: child?.pid,
      executable: childExecutable,
    }).catch(() => 'inconclusive');
    if (evidence !== 'owned')
      throw new Error('Redis listener is not the owned child; refusing to stop an unverified listener');
    return await shutdown();
  } finally {
    socket.destroy();
  }
}

function requestOwnedServiceStop(name, child, startupId, redisPort, options = {}) {
  if (!startupId) return Promise.reject(new Error('Owned service identity is unavailable'));
  if (name !== 'redis')
    return new Promise((resolve, reject) => {
      if (!child.connected) return reject(new Error('Owned service channel has closed'));
      child.send({ type: 'desktop:stop', startupId }, (error) => (error ? reject(error) : resolve()));
    });
  return stopOwnedRedis({ child, startupId, redisPort, options });
}

module.exports = { listenForDesktopStop, requestOwnedServiceStop };
