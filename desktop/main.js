const electron = require('electron');
const { app, BrowserWindow, Menu, dialog, ipcMain, net, session, shell, Notification } = electron;
const path = require('node:path');
const { resolveProjectRootFromDir } = require('./project-root');
const { installationIdentity, isInstallationShutdownRequest } = require('./installation-lifecycle');
const ServiceManager = require('./service-manager');
const { createServiceFailureHandler } = require('./service-failure-handler');
const { createStartupReporter, showStartupFailure } = require('./startup-state');
const { createStartupTimeline } = require('./startup-timing');
const { createHiddenMainWindow, createStartupSplash, showVisibleRenderer, waitForStartupSplash } = require('./visible-renderer');
const { installRendererNavigation } = require('./renderer-navigation');
const {
  resolveDesktopRuntime,
  initializeDesktopInstance,
  createDesktopLogger,
  prepareDesktopInstance,
} = require('./runtime-config');
const {
  createRendererLinkOrigins,
  createVersionedRendererUrl,
  resolveRendererLinkOrigins,
} = require('./renderer-link-policy');
const { safeErrorMessage } = require('./update-network-diagnostics');
const { createStartupFailureHandler } = require('./startup-failure-handler');
const { createShutdownController } = require('./shutdown-controller');
const { DESKTOP_APP_ID } = require('./app-identity');
const { createDesktopUpdateRuntime } = require('./desktop-update-runtime');
const { ensureValidMacInstallLocation } = require('./mac-install-location');
const { createInterfaceReloadHandler } = require('./interface-reload');
const { createWindowRecoveryController, installMainWindowLifecycle } = require('./window-recovery');
const { createLifecycleLogger } = require('./lifecycle-diagnostics');
const appLifecycle = require('./app-lifecycle');
const {
  createNativeDesktopTrayResult,
  createManualUpdateHandler,
  installMacApplicationMenu,
  showAboutDialog,
} = require('./desktop-update-menu');
if (process.platform === 'win32') {
  app.setAppUserModelId(DESKTOP_APP_ID);
}
const PROJECT_ROOT = resolveProjectRootFromDir(__dirname);
const desktopRuntime = resolveDesktopRuntime();
const FRONTEND_PORT = desktopRuntime.frontendPort;
const API_PORT = desktopRuntime.apiPort;
// Keep the renderer's API origin and cookies on localhost while using the IPv4 address verified at startup.
app.commandLine.appendSwitch('host-resolver-rules', `MAP localhost:${API_PORT} 127.0.0.1`);
prepareDesktopInstance(app, desktopRuntime);
const APP_URL = `http://localhost:${FRONTEND_PORT}`;
const APP_ORIGIN = new URL(APP_URL).origin;
const API_ORIGIN = new URL(`http://localhost:${API_PORT}`).origin;
const createBaseRendererLinkOrigins = () =>
  createRendererLinkOrigins({
    appOrigin: APP_ORIGIN,
    apiOrigin: API_ORIGIN,
    previewGatewayPort: Number.NaN,
  });
let rendererLinkOrigins = createBaseRendererLinkOrigins();
const QUIT_FOR_UPDATE_ARG = '--quit-owned-installation';
const userDataRoot = ServiceManager.USER_DATA_DIR;
const dbg = createDesktopLogger(userDataRoot);
const lifecycle = createLifecycleLogger(dbg);
const startupLogDir = path.join(userDataRoot, 'data', 'logs');
const reportStartup = createStartupReporter(startupLogDir);
const startupTimeline = createStartupTimeline({ component: 'desktop', emit: dbg });
startupTimeline.mark('main-initialized');
dbg(`Electron starting. ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE}`);
dbg(`process.type=${process.type}, versions.electron=${process.versions.electron}`);
appLifecycle.logRuntimeIdentity({ dbg, app, projectRoot: PROJECT_ROOT });

let mainWindow = null;
let mainWindowPresentable = false;
let splashWindow = null;
let splashStatus = { stage: 'preparing', notice: '' };
let tray = null;
let services = null;
let updater = null;
let updatePrompt = null;
let isQuitting = false;
let quitSource = null;
let startupPhase = 'booting';
const startupController = new AbortController();
const reloadInterface = createInterfaceReloadHandler({ dialog, MessageChannelMain: electron.MessageChannelMain });
const checkForUpdatesManually = createManualUpdateHandler({
  getUpdatePrompt: () => updatePrompt,
  getUpdater: () => updater,
});
async function refreshRendererLinkOrigins() {
  try {
    rendererLinkOrigins = await resolveRendererLinkOrigins({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      loadPreviewGatewayStatus: async () => {
        const response = await net.fetch(`${API_ORIGIN}/api/preview/status`, {
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      },
    });
  } catch (error) {
    rendererLinkOrigins = createBaseRendererLinkOrigins();
    dbg(`Could not resolve preview gateway origin: ${safeErrorMessage(error)}`);
  }
}
function getPresentableMainWindow() {
  // Keep early renderer IPC identity separate from permission to show the window.
  return mainWindowPresentable ? mainWindow : null;
}
async function createMainWindow() {
  // Service readiness can expire while resolving preview origins or loading
  // the first frame. Use the same owned child handles at both boundaries.
  const activeServices = services;
  activeServices.assertStartupProcessesRunning();
  mainWindow = createHiddenMainWindow(BrowserWindow, API_ORIGIN, APP_ORIGIN);

  mainWindow.setMenu(null);
  installRendererNavigation({
    window: mainWindow,
    appOrigin: APP_ORIGIN,
    apiOrigin: API_ORIGIN,
    getLinkOrigins: () => rendererLinkOrigins,
    shell,
    dbg,
  });
  mainWindow.webContents.on('did-navigate', () => updatePrompt?.markRendererUnavailable());
  installMainWindowLifecycle({
    window: mainWindow,
    lifecycle,
    getState: getWindowRecoveryState,
    onRendererUnavailable: () => updatePrompt?.markRendererUnavailable(),
    onRendererExited: (window) =>
      void reloadInterface(window, { rendererExited: true, reopenWindow: reopenMainWindow }),
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    mainWindowPresentable = false;
  });
  await mainWindow.loadURL('about:blank');
  startupController.signal.throwIfAborted();
  mainWindow.webContents.once('dom-ready', () => startupTimeline.mark('renderer-dom-ready'));
  mainWindow.webContents.once('did-finish-load', () => startupTimeline.mark('renderer-did-finish-load'));
  return startupTimeline.runPhase('renderer-visible', () =>
    showVisibleRenderer({
      window: mainWindow,
      url: createVersionedRendererUrl(APP_URL, app.getVersion()),
      startupId: activeServices.webStartupId,
      signal: startupController.signal,
      onVisible: () => {
        activeServices.assertStartupProcessesRunning();
        mainWindowPresentable = true;
        if (!updatePrompt?.presentPending()) mainWindow.show();
        const splash = splashWindow;
        splashWindow = null;
        if (splash && !splash.isDestroyed()) splash.close();
      },
    }),
  );
}

const shutdown = createShutdownController({
  app,
  startupController,
  getServices: () => services,
  setServices: (value) => (services = value),
  getTray: () => tray,
  setTray: (value) => (tray = value),
  getUpdater: () => updater,
  getUpdatePrompt: () => updatePrompt,
  setUpdatePrompt: (value) => (updatePrompt = value),
  setQuitting: (value) => (isQuitting = value),
  setPhase: (phase) => (startupPhase = phase),
  dbg,
});
function requestQuit(source = 'unknown') {
  quitSource = source;
  lifecycle('quit-requested', { source });
  return shutdown.quitApp();
}

const quitApp = () => requestQuit('startup-failure');

const getLifecycleState = () => ({ isQuitting, quitSource, trayAvailable: Boolean(tray), startupPhase });
const serviceOptions = {
  frontendPort: FRONTEND_PORT,
  apiPort: API_PORT,
  redisPort: desktopRuntime.redisPort,
  pluginNetworkFetch: net.fetch.bind(net),
  onUnexpectedExit: createServiceFailureHandler({ dialog, getState: getLifecycleState, requestQuit, dbg }),
};
appLifecycle.installAppLifecycleDiagnostics({ app, lifecycle, requestQuit, shutdown, getState: getLifecycleState });

function sendSplashStatus(stage = splashStatus.stage, notice = splashStatus.notice) {
  splashStatus = { stage, notice };
  if (!splashWindow || splashWindow.isDestroyed()) return;
  const contents = splashWindow.webContents;
  if (!contents.isDestroyed()) contents.send('splash-status', splashStatus);
}

const handleStartupFailure = createStartupFailureHandler({
  isQuitting: () => isQuitting,
  setPhase: (phase) => (startupPhase = phase),
  dbg,
  reportStartup,
  sendSplashStatus,
  stopServices: async () => {
    const activeServices = services;
    services = null;
    if (activeServices) await activeServices.stopAll();
  },
  showFailure: (message, error, allowRetry) =>
    showStartupFailure({ app, dialog, shell, message, error, userDataRoot, allowRetry }),
  quitApp,
});

const getWindowRecoveryState = () => ({
  ...getLifecycleState(),
  phase: startupPhase,
  mainWindow: getPresentableMainWindow(),
  splashWindow: splashWindow && !splashWindow.isDestroyed() && splashWindow.isVisible() ? splashWindow : null,
  services,
});
const windowRecovery = createWindowRecoveryController({
  getState: getWindowRecoveryState,
  createMainWindow,
  quitArg: QUIT_FOR_UPDATE_ARG,
  isShutdownRequest: isInstallationShutdownRequest,
  projectRoot: PROJECT_ROOT,
  getUserDataRoot: () => app.getPath('userData'),
  quitApp: () => requestQuit('window-recovery'),
  dbg,
  onRecoveryError: (error) => void handleStartupFailure(error),
});
function reopenMainWindow() {
  return windowRecovery.recreateMainWindowIfReady().catch((error) => {
    lifecycle('renderer-recovery-failed', { message: safeErrorMessage(error) });
    if (mainWindow && !mainWindowPresentable && !mainWindow.isDestroyed()) mainWindow.destroy();
    return false;
  });
}
app.on('second-instance', (_event, commandLine, _workingDirectory, identity) =>
  windowRecovery.handleSecondInstance(commandLine, identity),
);
app.on('ready', async () => {
  startupTimeline.mark('electron-ready');
  dbg('app ready event fired');
  if (!ensureValidMacInstallLocation({ app, dialog })) {
    return;
  }
  const gotTheLock = app.requestSingleInstanceLock(installationIdentity(PROJECT_ROOT, app.getPath('userData')));
  if (!gotTheLock) {
    await requestQuit('single-instance-lock');
    return;
  }
  lifecycle('single-instance-lock-acquired', { userDataRoot: app.getPath('userData') });
  if (process.argv.includes(QUIT_FOR_UPDATE_ARG)) {
    await requestQuit('installer');
    return;
  }

  splashWindow = createStartupSplash(BrowserWindow, API_ORIGIN, {
    getStatus: () => splashStatus,
    onVisible: (source) => startupTimeline.mark('splash-visible', { source }),
    onMilestone: startupTimeline.mark,
    onError: (error) => lifecycle('splash-load-failed', { message: safeErrorMessage(error) }),
    onFatal: handleStartupFailure,
  });
  lifecycle('splash-created');
  startupPhase = 'starting';
  initializeDesktopInstance(session, desktopRuntime, PROJECT_ROOT);
  lifecycle('desktop-instance-initialized', { isolated: Boolean(desktopRuntime.instanceRoot) });
  const showAbout = () => showAboutDialog({ app, dialog, onManualUpdate: checkForUpdatesManually });
  lifecycle('tray-create-requested');
  const trayResult = createNativeDesktopTrayResult({
    electron,
    getMainWindow: getPresentableMainWindow,
    onManualUpdate: checkForUpdatesManually,
    onReloadInterface: (window) =>
      reloadInterface(window, { reopenWindow: startupPhase === 'ready' && !isQuitting ? reopenMainWindow : undefined }),
    onQuit: () => requestQuit('tray'),
    showAbout,
  });
  if (trayResult.status === 'created') {
    tray = trayResult.tray;
    appLifecycle.logTrayCreated({ lifecycle, tray, app, iconPath: trayResult.iconPath });
  } else {
    lifecycle('tray-create-failed', trayResult.error);
    void dialog
      .showMessageBox({
        type: 'warning',
        buttons: ['OK'],
        title: 'Clowder AI',
        message: '系统托盘不可用',
        detail: '关闭窗口时将保持窗口打开。请查看桌面日志以诊断托盘创建失败原因。',
      })
      .catch((error) => lifecycle('tray-failure-notice-failed', { message: safeErrorMessage(error) }));
  }
  installMacApplicationMenu({ app, Menu, onManualUpdate: checkForUpdatesManually, showAbout });

  services = new ServiceManager(PROJECT_ROOT, { ...serviceOptions, onStartupStage: sendSplashStatus });
  ({ updater, updatePrompt } = createDesktopUpdateRuntime({
    app,
    net,
    netSession: session.defaultSession,
    ipcMain,
    shell,
    dialog,
    Notification,
    getMainWindow: () => mainWindow,
    getPresentableMainWindow,
    getTray: () => tray,
    trustedOrigin: APP_ORIGIN,
    quitApp: () => requestQuit('update'),
    stopServices: async () => {
      const activeServices = services;
      services = null;
      rendererLinkOrigins = createBaseRendererLinkOrigins();
      if (activeServices) await activeServices.stopAll();
    },
    startServices: async () => {
      services = new ServiceManager(PROJECT_ROOT, serviceOptions);
      await services.startAll();
      await refreshRendererLinkOrigins();
    },
    dbg,
    userDataRoot,
    platform: process.platform,
    arch: process.arch,
  }));
  const upgradeResult = await updater.checkPendingUpgrade();
  try {
    if (upgradeResult === 'quitting' || isQuitting || startupPhase === 'failed') return;
    if (process.platform === 'win32') await waitForStartupSplash(splashWindow, startupController.signal);
    if (isQuitting || startupPhase === 'failed') return;
    dbg('startAll() called');
    reportStartup('starting');
    await services.startAll();
    startupTimeline.mark('services-ready');
    sendSplashStatus('interface');
    await startupTimeline.runPhase('preview-origin', () => refreshRendererLinkOrigins());
    startupController.signal.throwIfAborted();
    dbg('startAll() done — creating main window');
    await createMainWindow();
    startupController.signal.throwIfAborted();
    startupPhase = 'ready';
    reportStartup('ready');
  } catch (err) {
    await handleStartupFailure(err);
  }
});
