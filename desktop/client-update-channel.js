const { randomUUID } = require('node:crypto');

// Reuse the exact child handle used by ServiceManager for owned shutdown. No
// HTTP listener, browser token, executable argument, or path is exposed here.
function requestClientUpdate(child, startupId, op, input, lease) {
  if (!startupId || !child?.connected) return Promise.reject(new Error('Update service unavailable'));
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(disconnected, op === 'check' ? 60_000 : 5_000);
    function finish(error, value) {
      clearTimeout(timer);
      child.off('message', receive);
      child.off('disconnect', disconnected);
      if (error) reject(error);
      else resolve(value);
    }
    function disconnected() {
      finish(new Error('Update service unavailable'));
    }
    function receive(message) {
      if (message?.type !== 'desktop:client-update-result' || message.id !== id) return;
      if (message.ok !== true) return finish(new Error('Update provider refused the request'));
      finish(null, message.value);
    }
    child.on('message', receive);
    child.once('disconnect', disconnected);
    child.send({ type: 'desktop:client-update', startupId, id, op, input, lease }, (error) => {
      if (error) finish(error);
    });
  });
}

module.exports = { requestClientUpdate };
