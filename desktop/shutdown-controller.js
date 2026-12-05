// Owns the single coordinated shutdown path shared by quitApp() and the
// Electron `before-quit` event. Electron does not await async event handlers,
// so `before-quit` blocks exit until services stop; quitApp() is idempotent and
// always reaches the same stop-order (schedule → services → tray → app.quit()).

const { safeErrorMessage } = require('./update-network-diagnostics');

function createShutdownController({
  app,
  startupController,
  getServices,
  setServices,
  getTray,
  setTray,
  getUpdater,
  getUpdatePrompt,
  setUpdatePrompt,
  setQuitting,
  setPhase,
  dbg,
  onRestartRefused,
}) {
  let quitPromise = null;
  let quitCompleted = false;

  function beginShutdown() {
    setQuitting(true);
    setPhase('quitting');
    startupController.abort(new Error('Desktop startup cancelled'));
    getUpdater()?.stopSchedule();
    getUpdatePrompt()?.dispose();
    setUpdatePrompt(null);
  }

  async function stopServices(verifyExit = false) {
    const activeServices = getServices();
    if (!activeServices) return true;
    let stopped = false;
    try {
      stopped = (await activeServices.stopAll(verifyExit ? { verifyExit: true, graceful: true } : undefined)) !== false;
      return stopped;
    } catch (error) {
      dbg(`Service shutdown failed: ${safeErrorMessage(error)}`);
      return false;
    } finally {
      if ((!verifyExit || stopped) && getServices() === activeServices) setServices(null);
    }
  }

  function destroyTray() {
    const activeTray = getTray();
    setTray(null);
    if (!activeTray) {
      dbg('[lifecycle] tray-destroy-skipped {"reason":"not-created"}');
      return;
    }
    dbg(
      `[lifecycle] tray-destroy-requested ${JSON.stringify({
        trayDestroyed: Boolean(activeTray.isDestroyed?.()),
      })}`,
    );
    try {
      activeTray.destroy();
      dbg('[lifecycle] tray-destroyed');
    } catch (error) {
      dbg(`[lifecycle] tray-destroy-failed ${JSON.stringify({ message: safeErrorMessage(error) })}`);
    }
  }

  function quitApp({ restart = false } = {}) {
    if (!quitPromise) {
      beginShutdown();
      quitPromise = (async () => {
        const stopped = await stopServices(restart);
        if (restart && !stopped) {
          dbg('Coordinated restart cancelled: owned service exit was not confirmed');
          setQuitting(false);
          setPhase('failed');
          quitPromise = null;
          await onRestartRefused?.();
          return;
        }
        destroyTray();
        quitCompleted = true;
        if (restart) app.relaunch();
        app.quit();
      })();
    }
    return quitPromise;
  }

  function handleBeforeQuit(event) {
    beginShutdown();
    // No owned services means nothing to drain; let Electron exit normally.
    // Once the coordinated quit has finished, app.quit() is the terminal event.
    if (quitCompleted || (!getServices() && !quitPromise)) return quitPromise;
    // Block the quit, drain services, then re-issue quitApp's terminal app.quit().
    event.preventDefault();
    quitPromise =
      quitPromise ??
      (async () => {
        await stopServices();
        destroyTray();
        quitCompleted = true;
        app.quit();
      })();
    return quitPromise;
  }

  return { quitApp, handleBeforeQuit };
}

module.exports = { createShutdownController };
