const net = require('node:net');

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

function requestOwnedServiceStop(name, child, startupId, redisPort) {
  if (!startupId) return Promise.reject(new Error('Owned service identity is unavailable'));
  if (name !== 'redis')
    return new Promise((resolve, reject) => {
      if (!child.connected) return reject(new Error('Owned service channel has closed'));
      child.send({ type: 'desktop:stop', startupId }, (error) => (error ? reject(error) : resolve()));
    });
  // Redis closes this exact connection after SHUTDOWN SAVE. Its startup marker is
  // queried first on the same connection so an unrelated listener receives no stop.
  return new Promise((resolve, reject) => {
    const expected = '*2\r\n$12\r\nsyslog-ident\r\n$' + startupId.length + '\r\n' + startupId + '\r\n';
    const socket = net.createConnection({ host: '127.0.0.1', port: redisPort });
    let reply = '';
    let requested = false;
    socket.setTimeout(10000);
    socket.once('connect', () => socket.write('CONFIG GET syslog-ident\r\n'));
    socket.on('data', (chunk) => {
      if (requested) return socket.destroy(new Error('Redis did not acknowledge a clean shutdown'));
      reply += chunk.toString('ascii');
      if (!expected.startsWith(reply))
        return socket.destroy(new Error('Redis identity does not match the owned child'));
      if (reply === expected) {
        requested = true;
        socket.write('SHUTDOWN SAVE\r\n');
      }
    });
    socket.once('timeout', () => socket.destroy(new Error('Owned Redis shutdown timed out')));
    socket.once('error', reject);
    socket.once('close', (hadError) => {
      if (!hadError && requested) resolve();
      else reject(new Error('Owned Redis shutdown was not confirmed'));
    });
  });
}

module.exports = { listenForDesktopStop, requestOwnedServiceStop };
