const { safeErrorMessage } = require('./update-network-diagnostics');
const { getStartupErrorDiagnostics, logStartupErrorDiagnostics } = require('./startup-error-diagnostics');

/** Share the visible startup failure path between first launch and window recovery. */
function createStartupFailureHandler({
  isQuitting,
  setPhase,
  dbg,
  reportStartup,
  sendSplashStatus,
  stopServices,
  showFailure,
  quitApp,
}) {
  let handling = null;
  const logUnfinished = (stage, error) =>
    dbg(`Desktop startup failure: could not ${stage}: ${safeErrorMessage(error)}`);

  return (error) => {
    if (isQuitting()) return Promise.resolve();
    if (!handling) {
      const message = safeErrorMessage(error);
      const diagnostics = getStartupErrorDiagnostics(error);
      setPhase('failed');
      dbg(`Desktop startup FAILED: ${message}`);
      logStartupErrorDiagnostics(dbg, diagnostics);
      reportStartup('failed', message, diagnostics);
      sendSplashStatus('failed');
      // One failure owns the shutdown: later failures share the same promise, so
      // services are stopped once and the returned promise is never orphaned.
      handling = (async () => {
        let allowRetry = false;
        try {
          await stopServices();
          allowRetry = true;
        } catch (stopError) {
          logUnfinished('stop services', stopError);
        }
        try {
          const outcome = (await showFailure(message, error, allowRetry)) ?? 'quit';
          // A relaunch already replaced this process; quitting here would race it.
          if (outcome === 'relaunch') return;
        } catch (showError) {
          logUnfinished('show the failure dialog', showError);
        }
        try {
          await quitApp();
        } catch (quitError) {
          logUnfinished('quit', quitError);
        }
      })();
    }
    return handling;
  };
}

module.exports = { createStartupFailureHandler };
