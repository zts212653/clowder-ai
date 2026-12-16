const { isAllowedRendererLink, isAllowedRendererDownload } = require('./renderer-link-policy');
const { isExpectedOrigin } = require('./update-prompt-controller');
const { safeErrorMessage, safeHost } = require('./update-network-diagnostics');

/** Keep renderer navigation policy separate from the desktop startup lifecycle. */
function installRendererNavigation({ window, appOrigin, apiOrigin, getLinkOrigins, shell, dbg }) {
  const isSameOriginPluginPage = (parsed) =>
    isExpectedOrigin(parsed.href, appOrigin) && parsed.pathname.startsWith('/api/plugins/');
  const guardAppNavigation = (event) => {
    if (event.isMainFrame === false || isExpectedOrigin(event.url, appOrigin)) return;
    event.preventDefault();
    dbg(`Blocked renderer navigation outside app origin: ${safeHost(event.url)}`);
  };
  // A page-server proxied plugin route shares the Electron default session (and its owner
  // cookie) only when it opens as an Electron child window. Opening it in the system
  // browser instead gets no cookie and turns the credential read into a 401.
  const guardChildNavigation = (event) => {
    if (event.isMainFrame === false || isExpectedOrigin(event.url, appOrigin)) return;
    event.preventDefault();
    dbg(`Blocked plugin preview navigation outside app origin: ${safeHost(event.url)}`);
  };
  const installChildWindowGuards = (childWindow) => {
    childWindow.webContents.on('will-navigate', guardChildNavigation);
    childWindow.webContents.on('will-redirect', guardChildNavigation);
    childWindow.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:') {
          void shell
            .openExternal(url)
            .catch((error) => dbg(`Could not open child-window link: ${safeErrorMessage(error)}`));
        }
      } catch {
        dbg('Blocked malformed child-window link');
      }
      return { action: 'deny' };
    });
  };
  window.webContents.on('will-navigate', (event) => {
    if (event.isMainFrame !== false && isAllowedRendererDownload(event.url, apiOrigin)) {
      event.preventDefault();
      window.webContents.downloadURL(event.url);
      dbg(`Started trusted renderer download: ${safeHost(event.url)}`);
      return;
    }
    guardAppNavigation(event);
  });
  window.webContents.on('will-redirect', guardAppNavigation);
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (isSameOriginPluginPage(parsed)) {
        // Never mount plugin-generated HTML with the host desktop preload / Node surface.
        // Clearing preload keeps IPC out of the child while it stays in the Electron
        // session and inherits the owner cookie used by /api/plugins reads.
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              preload: undefined,
            },
          },
        };
      }
      if (!isAllowedRendererLink(parsed.href, getLinkOrigins())) {
        dbg(`Blocked non-HTTPS renderer link: ${parsed.protocol}`);
        return { action: 'deny' };
      }
      void shell.openExternal(url).catch((error) => dbg(`Could not open renderer link: ${safeErrorMessage(error)}`));
    } catch {
      dbg('Blocked malformed renderer link');
    }
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', installChildWindowGuards);
}
module.exports = { installRendererNavigation };
