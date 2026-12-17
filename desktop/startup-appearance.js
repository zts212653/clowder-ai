const { desktopSettingsPath, isStartupThemeMode, loadSettings, saveSettings } = require('./update-checker');
const { isTrustedSender, isTrustedWindow } = require('./update-prompt-controller');

const STARTUP_THEME_CHANNEL = 'desktop-startup:theme';

function installStartupAppearance(
  { app, ipcMain, nativeTheme },
  userDataRoot,
  getMainWindow,
  trustedOrigin,
  dbg,
  platform = process.platform,
) {
  if (platform !== 'win32') return;
  const settingsPath = desktopSettingsPath(userDataRoot);
  let mode = loadSettings(settingsPath).startupThemeMode;
  const remember = (event, value) => {
    if (!isStartupThemeMode(value) || !isTrustedSender(event, getMainWindow(), trustedOrigin)) return;
    const settings = loadSettings(settingsPath);
    if (settings.startupThemeMode === value) return;
    try {
      saveSettings(settingsPath, { ...settings, startupThemeMode: value });
      mode = value;
    } catch {
      dbg('Could not save the desktop startup theme');
    }
  };
  ipcMain.on(STARTUP_THEME_CHANNEL, remember);
  app.once('quit', () => ipcMain.removeListener(STARTUP_THEME_CHANNEL, remember));

  return {
    colorMode: () => (mode === 'dark' || (mode === 'system' && nativeTheme.shouldUseDarkColors) ? 'dark' : 'light'),
    requestSavedMode() {
      const window = getMainWindow();
      if (!isTrustedWindow(window, trustedOrigin)) return;
      try {
        window.webContents.send(STARTUP_THEME_CHANNEL);
      } catch {
        dbg('Could not request the saved workspace theme');
      }
    },
  };
}

module.exports = { installStartupAppearance, STARTUP_THEME_CHANNEL };
