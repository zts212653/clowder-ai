const { execFile } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { windowsRedisListenerPid } = require('./redis-listener-ownership');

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

function isChildAlive(child) {
  return Boolean(
    child && Number.isInteger(child.pid) && child.pid > 0 && child.exitCode == null && child.signalCode == null,
  );
}

// Resolve the single local listener PID for the port. Windows uses the numeric TCP table
// (language-independent enough for the shipped layout); POSIX uses lsof when available.
async function redisListenerPid(port) {
  if (process.platform === 'win32') {
    const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const { stdout } = await promisify(execFile)(path.join(system32, 'netstat.exe'), ['-ano'], {
      windowsHide: true,
      timeout: 6000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return windowsRedisListenerPid(stdout, port);
  }
  const { stdout } = await promisify(execFile)('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    timeout: 6000,
    maxBuffer: 64 * 1024,
  });
  const pids = [...new Set(stdout.split(/\s+/).filter(Boolean))];
  return pids.length === 1 ? pids[0] : undefined;
}

/** Only a live child whose PID owns the exact listener may authorize a legacy stop. */
async function listenerOwnedByChild(child, port, lookup = redisListenerPid) {
  if (!isChildAlive(child)) return false;
  let listenerPid;
  try {
    listenerPid = await lookup(port);
  } catch {
    return false;
  }
  if (!listenerPid || String(listenerPid) !== String(child.pid)) return false;
  return isChildAlive(child);
}

// Legacy Redis on Windows (e.g. 5.x) may not expose syslog-ident through CONFIG GET.
// The marker is preferred; when it is unavailable the live child PID must equal the
// listener PID before SHUTDOWN SAVE is sent. A mismatched or non-empty marker never stops.
function classifySyslogIdentReply(reply, expectedId) {
  if (!reply) return 'wait';
  if (reply.startsWith('-')) return reply.includes('\r\n') ? 'unavailable' : 'wait';
  if (reply.startsWith('*0')) return reply.startsWith('*0\r\n') ? 'unavailable' : 'wait';
  const header = /^\*2\r\n\$12\r\nsyslog-ident\r\n\$(\d{1,6})\r\n/.exec(reply);
  if (!header) return reply.length > 4096 ? 'malformed' : 'wait';
  const end = header[0].length + Number(header[1]);
  if (reply.length < end + 2) return 'wait';
  if (reply.slice(end, end + 2) !== '\r\n') return 'malformed';
  const value = reply.slice(header[0].length, end);
  if (value === expectedId) return 'match';
  if (value.length === 0) return 'unavailable';
  return 'different';
}

function requestOwnedServiceStop(name, child, startupId, redisPort, options = {}) {
  if (!startupId) return Promise.reject(new Error('Owned service identity is unavailable'));
  if (name !== 'redis')
    return new Promise((resolve, reject) => {
      if (!child.connected) return reject(new Error('Owned service channel has closed'));
      child.send({ type: 'desktop:stop', startupId }, (error) => (error ? reject(error) : resolve()));
    });
  // Redis closes this exact connection after SHUTDOWN SAVE. Its startup marker is
  // queried first on the same connection so an unrelated listener receives no stop.
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: redisPort });
    let reply = '';
    let requested = false;
    let settled = false;
    let verifying = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(message));
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve();
    };
    const requestStop = () => {
      if (settled || requested) return;
      requested = true;
      socket.write('SHUTDOWN SAVE\r\n');
    };
    const verifyLegacyOwnership = async () => {
      const lookup = options?.listenerPid ?? redisListenerPid;
      let owned = false;
      try {
        owned = await listenerOwnedByChild(child, redisPort, lookup);
      } catch {
        owned = false;
      }
      if (settled) return;
      if (!owned) return fail('Redis identity is unavailable and listener ownership could not be verified');
      requestStop();
    };
    socket.setTimeout(10000);
    socket.once('connect', () => socket.write('CONFIG GET syslog-ident\r\n'));
    socket.on('data', (chunk) => {
      if (settled) return;
      if (requested) return fail('Redis did not acknowledge a clean shutdown');
      if (verifying) return;
      reply += chunk.toString('utf8');
      if (reply.length > 8192) return fail('Redis identity response was too large');
      const state = classifySyslogIdentReply(reply, startupId);
      if (state === 'wait') return;
      if (state === 'match') return requestStop();
      if (state === 'different') return fail('Redis identity does not match the owned child');
      if (state === 'malformed') return fail('Redis identity response was malformed');
      if (state === 'unavailable') {
        verifying = true;
        void verifyLegacyOwnership();
      }
    });
    socket.once('timeout', () => fail('Owned Redis shutdown timed out'));
    socket.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    socket.once('close', (hadError) => {
      if (settled) return;
      if (!hadError && requested) return succeed();
      fail('Owned Redis shutdown was not confirmed');
    });
  });
}

module.exports = { listenForDesktopStop, requestOwnedServiceStop };
