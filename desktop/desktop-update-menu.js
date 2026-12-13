// Desktop tray and application-menu wiring for updater entry points.
const path = require('node:path');
const { logTrayCreated } = require('./app-lifecycle');
const { safeErrorMessage } = require('./update-network-diagnostics');
const { DESKTOP_LOG_RETENTION_DAYS } = require('./desktop-log-writer');

function presentWindow(window) {
  if (!window || window.isDestroyed?.()) return;
  if (window.isMinimized?.()) window.restore();
  window.show();
  window.focus?.();
}

function createManualUpdateHandler({ getUpdatePrompt, getUpdater }) {
  return () => {
    if (getUpdatePrompt()?.presentPending()) return 'presented';
    void getUpdater()?.checkForUpdates({ manual: true });
    return 'started';
  };
}

function showAboutDialog({ app, dialog, onManualUpdate }) {
  const version = app.getVersion();
  void dialog
    .showMessageBox({
      type: 'info',
      buttons: ['Check for Updates', 'OK'],
      defaultId: 1,
      cancelId: 1,
      title: 'About Clowder AI',
      message: `Clowder AI v${version}`,
      detail: [
        'Multi-Agent Collaboration Platform',
        '',
        `Version: ${version}`,
        `Electron: ${process.versions.electron}`,
        `Node: ${process.versions.node}`,
        '',
        'License: AGPL-3.0',
        'https://github.com/zts212653/clowder-ai',
      ].join('\n'),
    })
    .then((result) => {
      if (result.response === 0) onManualUpdate();
    });
}

function serializeTrayError(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    stack: error?.stack,
  };
}

function installDesktopTray({ lifecycle, electron, ...options }) {
  const { app, dialog } = electron;
  lifecycle('tray-create-requested');
  const trayResult = createNativeDesktopTrayResult({ electron, ...options });
  if (trayResult.status === 'created') {
    const tray = trayResult.tray;
    logTrayCreated({ lifecycle, tray, app, iconPath: trayResult.iconPath });
    return tray;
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
  return null;
}

function createNativeDesktopTrayResult({ electron, platform = process.platform, ...options }) {
  const iconPath = path.join(__dirname, 'assets', platform === 'win32' ? 'icon.ico' : 'icon.png');
  return { ...createDesktopTrayResult({ ...electron, ...options, platform, iconPath }), iconPath };
}

function createDesktopTrayResult({
  Menu,
  Tray,
  dialog,
  nativeImage,
  platform = process.platform,
  iconPath,
  getMainWindow,
  onManualUpdate,
  onReloadInterface,
  desktopLogRetention,
  onQuit,
  showAbout,
}) {
  let tray = null;
  try {
    const image =
      platform === 'darwin' && nativeImage
        ? nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 })
        : iconPath;
    tray = new Tray(image);
    tray.setToolTip('Clowder AI');
    const setContextMenu = () =>
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Show Clowder AI', click: () => presentWindow(getMainWindow()) },
          ...(platform === 'win32' && onReloadInterface
            ? [
                {
                  label: '重新加载界面',
                  click: () => {
                    const window = getMainWindow();
                    presentWindow(window);
                    void onReloadInterface(window);
                  },
                },
              ]
            : []),
          ...(platform === 'win32' && desktopLogRetention
            ? [
                {
                  label: '桌面日志保留',
                  submenu: DESKTOP_LOG_RETENTION_DAYS.map((days) => ({
                    label: days === DESKTOP_LOG_RETENTION_DAYS[0] ? `${days} 天（默认）` : `${days} 天`,
                    type: 'radio',
                    checked: desktopLogRetention.getDays() === days,
                    click: () => {
                      if (desktopLogRetention.setDays(days)) return;
                      setContextMenu();
                      dialog.showErrorBox('Clowder AI', '无法保存桌面日志保留设置。');
                    },
                  })),
                },
              ]
            : []),
          { type: 'separator' },
          { label: 'About', click: showAbout },
          { label: 'Check for Updates', click: onManualUpdate },
          { type: 'separator' },
          { label: 'Quit', click: onQuit },
        ]),
      );
    setContextMenu();
    tray.on('double-click', () => presentWindow(getMainWindow()));
    return { status: 'created', tray, error: null };
  } catch (error) {
    try {
      tray?.destroy?.();
    } catch {}
    return { status: 'failed', tray: null, error: serializeTrayError(error) };
  }
}

// Keep the original Tray|null contract for existing callers. The main process
// opts into the structured result so failures cannot be silently downgraded.
function createDesktopTray(options) {
  return createDesktopTrayResult(options).tray;
}

function installMacApplicationMenu({ app, Menu, onManualUpdate, showAbout }) {
  if (process.platform !== 'darwin') return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { label: 'About Clowder AI', click: showAbout },
          { label: 'Check for Updates…', click: onManualUpdate },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
    ]),
  );
}

module.exports = {
  installDesktopTray,
  createDesktopTray,
  createDesktopTrayResult,
  createNativeDesktopTrayResult,
  createManualUpdateHandler,
  installMacApplicationMenu,
  showAboutDialog,
};
