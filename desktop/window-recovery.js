const { installRendererProcessDiagnostics } = require('./app-lifecycle');
const { decideWindowClose } = require('./window-close-policy');

/**
 * Decide how a second launch should recover the visible desktop surface.
 * This pure decision keeps startup/splash/ready behavior testable without
 * importing Electron. It never starts a second service owner.
 */
function resolveWindowRecoveryAction({ phase, hasMainWindow, hasSplashWindow, isQuitting }) {
  if (isQuitting || phase === 'quitting') return 'ignore';
  if (hasMainWindow) return 'focus-main';
  if (phase !== 'ready') return hasSplashWindow ? 'show-splash' : 'ignore';
  return 'recreate-main';
}

function createWindowRecoveryController({
  getState,
  createMainWindow,
  quitArg,
  isShutdownRequest,
  projectRoot,
  getUserDataRoot,
  quitApp,
  chooseSameInstance,
  restartOwned,
  dbg,
  onRecoveryError,
}) {
  let mainWindowCreation = null;
  let choice;
  const focusWindow = (window) => {
    if (!window || window.isDestroyed()) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  };
  const recreateMainWindowIfReady = async () => {
    const state = getState();
    if (state.isQuitting || state.phase !== 'ready' || !state.services) return false;
    if (mainWindowCreation) return mainWindowCreation;
    const window = state.mainWindow;
    if (window && !window.isDestroyed()) {
      if (window.webContents?.isDestroyed() === false) return focusWindow(window);
      window.destroy();
    }
    mainWindowCreation = createMainWindow()
      .then(() => true)
      .finally(() => {
        mainWindowCreation = null;
      });
    return mainWindowCreation;
  };
  const handleSecondInstance = (commandLine, identity) => {
    if (commandLine.includes(quitArg)) {
      if (!isShutdownRequest(identity, projectRoot, getUserDataRoot())) return;
      dbg('Installer requested coordinated shutdown');
      void quitApp();
      return;
    }
    const state = getState();
    const action = resolveWindowRecoveryAction({
      phase: state.phase,
      hasMainWindow: Boolean(state.mainWindow && !state.mainWindow.isDestroyed()),
      hasSplashWindow: Boolean(state.splashWindow && !state.splashWindow.isDestroyed()),
      isQuitting: state.isQuitting,
    });
    dbg(`Second instance recovery action: ${action}`);
    if (action === 'focus-main') focusWindow(state.mainWindow);
    else if (action === 'show-splash') focusWindow(state.splashWindow);
    else if (action === 'recreate-main') void recreateMainWindowIfReady().catch((error) => onRecoveryError?.(error));
    if (action === 'ignore' || !chooseSameInstance || !isShutdownRequest(identity, projectRoot, getUserDataRoot()))
      return;
    if (!choice) {
      choice = chooseSameInstance()
        .then((selected) => {
          if (selected === 'restart' && !getState().isQuitting) return restartOwned();
        })
        .catch((error) => dbg(`Could not show the existing instance: ${error.message}`))
        .finally(() => {
          choice = undefined;
        });
    }
    return choice;
  };
  return { handleSecondInstance, recreateMainWindowIfReady };
}

function installMainWindowLifecycle({
  window,
  lifecycle,
  getState,
  onRendererUnavailable,
  onRendererExited,
  platform = process.platform,
}) {
  const { webContents } = window;
  installRendererProcessDiagnostics({
    webContents,
    lifecycle,
    onUnavailable: () => {
      onRendererUnavailable();
      const { phase, isQuitting, mainWindow } = getState();
      if (platform === 'win32' && phase === 'ready' && !isQuitting && mainWindow === window) onRendererExited(window);
    },
  });
  window.on('close', (event) => {
    const { isQuitting, trayAvailable } = getState();
    const decision = decideWindowClose({ platform, isQuitting, trayAvailable });
    lifecycle('window-close-requested', { ...decision, trayAvailable, isQuitting });
    if (decision.action === 'allow') return;
    event.preventDefault();
    if (decision.action === 'hide') {
      window.hide();
      lifecycle('window-close-hidden', { reason: decision.reason });
    } else {
      lifecycle('window-close-kept-visible', { reason: decision.reason });
    }
  });
}

module.exports = { resolveWindowRecoveryAction, createWindowRecoveryController, installMainWindowLifecycle };
