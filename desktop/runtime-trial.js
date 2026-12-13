const { getInstallType } = require('./update-downloader');
const { createRuntimeSlots } = require('./runtime-slots');
const { safeErrorMessage } = require('./update-network-diagnostics');

// Called once, after instance ownership is established. A failed trial never
// consumes the one-shot workspace hand-off intended for the restored client.
function createRuntimeTrial({ app, installRoot, userDataRoot, getServices, onUnexpectedExit, dbg }) {
  const startupReady = Promise.withResolvers();
  const clientReady = Promise.withResolvers();
  let slots;
  let trial = false;
  let runtimeRoot = installRoot;
  if (
    app.isPackaged &&
    process.platform === 'win32' &&
    getInstallType(app.getAppPath(), userDataRoot) === 'installer'
  ) {
    try {
      slots = createRuntimeSlots({ userDataRoot, installRoot, shellVersion: app.getVersion() });
      slots.beginTrial();
      runtimeRoot = slots.resolveRoot();
      trial = slots.read().pendingTrial;
    } catch (error) {
      dbg(`Runtime slot unavailable, using installed baseline: ${safeErrorMessage(error)}`);
      slots = undefined;
      runtimeRoot = installRoot;
    }
  }
  return {
    serviceOptions: {
      runtimeRoot,
      runtimeVersion: slots?.read().version,
      onUnexpectedExit(event) {
        if (trial) clientReady.reject(new Error('Trial service exited'));
        else onUnexpectedExit(event);
      },
    },
    bindings: {
      slots,
      startupReady: startupReady.promise,
      onClientReady: clientReady.resolve,
      request: async (...args) => getServices().requestClientUpdate(...args),
    },
    async launch(start) {
      if (trial) {
        try {
          const result = await slots.confirmTrial({
            probeHealth: () => getServices().probeRuntimeHealth(),
            rendererReady: Promise.all([start(), clientReady.promise]),
            timeoutMs: 30_000,
          });
          if (!result.confirmed) throw new Error(result.reason);
          trial = false;
        } catch (error) {
          if (slots.read().pendingTrial) slots.rollback('startup_failed');
          dbg(`Runtime trial rolled back: ${safeErrorMessage(error)}`);
          return false;
        }
      } else await start();
      startupReady.resolve();
      return true;
    },
    async stop() {
      const services = getServices();
      if (services && !(await services.stopAll({ verifyExit: true, graceful: true }))) {
        throw new Error('Could not confirm service shutdown');
      }
    },
  };
}

module.exports = { createRuntimeTrial };
