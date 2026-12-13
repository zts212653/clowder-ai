// Owns the Electron dependency wiring between UpdateManager and its renderer controller.

const UpdateManager = require('./update-manager');
const { createClientUpdateController } = require('./client-update-controller');
const { UpdatePromptController } = require('./update-prompt-controller');
const { safeErrorMessage } = require('./update-network-diagnostics');

function createDesktopUpdateRuntime({
  app,
  net,
  netSession,
  ipcMain,
  shell,
  dialog,
  Notification,
  getMainWindow,
  getPresentableMainWindow,
  getTray,
  dbg,
  trustedOrigin,
  userDataRoot,
  platform,
  arch,
  quitApp,
  stopServices,
  startServices,
  slots,
  request,
  startupReady,
  onClientReady,
}) {
  let updater;
  const client =
    request &&
    createClientUpdateController({
      app,
      net,
      netSession,
      ipcMain,
      shell,
      getMainWindow,
      dbg,
      trustedOrigin,
      userDataRoot,
      platform,
      arch,
      quitApp,
      stopServices,
      startServices,
      slots,
      request,
      startupReady,
      onReady: () => {
        onClientReady();
        updater?.startSchedule();
      },
    });
  const updatePrompt = new UpdatePromptController({
    ipcMain,
    getMainWindow,
    getPresentableMainWindow,
    openExternal: (url) => shell.openExternal(url),
    dbg,
    trustedOrigin,
    getUpdateSettings: () => updater.getSettings(),
    setUpdateAutoCheck: (enabled) => updater.setAutoCheck(enabled),
    onCheckForUpdates: () => updater.checkForUpdates({ manual: true }),
    onRendererReady: () => updater?.startSchedule(),
  });

  updater = new UpdateManager({
    app,
    checkProvider: client?.check,
    net,
    netSession,
    showUpdatePrompt: (prompt, options) => updatePrompt.show(prompt, options),
    showDialog: (opts) => dialog.showMessageBox(opts).then((result) => result.response),
    showNotification: (title, body) => {
      try {
        new Notification({ title, body }).show();
      } catch {}
    },
    setProgressBar: (progress, context) => {
      try {
        getMainWindow()?.setProgressBar(progress);
      } catch {}
      try {
        const tray = getTray();
        if (tray) {
          if (progress >= 0 && progress <= 1) {
            tray.setToolTip(`Clowder AI — Downloading update ${Math.round(progress * 100)}%`);
          } else {
            tray.setToolTip('Clowder AI');
          }
        }
      } catch {}
      try {
        updatePrompt.setProgress(
          progress >= 0 && context
            ? {
                phase: 'downloading',
                version: context.version,
                assetName: context.assetName,
                progress,
              }
            : null,
        );
      } catch (error) {
        dbg(`Could not project update progress: ${safeErrorMessage(error)}`);
      }
    },
    openExternal: (url) => shell.openExternal(url),
    openPath: (targetPath) => shell.openPath(targetPath),
    quitApp,
    stopServices,
    startServices,
    dbg,
    userDataRoot,
    platform,
    arch,
  });

  if (client) app.once('will-quit', client.dispose);
  return { updater, updatePrompt };
}

module.exports = { createDesktopUpdateRuntime };
