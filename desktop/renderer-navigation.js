const {
  isAllowedAuthPopupNavigation,
  isAllowedRendererLink,
  isAllowedRendererDownload,
} = require('./renderer-link-policy');
const { getAuthPopupGrants } = require('./auth-popup-grants');
const { isExpectedOrigin } = require('./update-prompt-controller');
const { safeErrorMessage, safeHost } = require('./update-network-diagnostics');

const AUTH_POPUP_WEB_PREFERENCES = Object.freeze({
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
});

/** Keep renderer navigation policy separate from the desktop startup lifecycle. */
function installRendererNavigation({
  window,
  appOrigin,
  apiOrigin,
  getLinkOrigins,
  authPopupGrants = getAuthPopupGrants(),
  shell,
  dbg,
}) {
  const pendingAuthPopups = new Map();
  const guardAppNavigation = (event) => {
    if (event.isMainFrame === false || isExpectedOrigin(event.url, appOrigin)) return;
    event.preventDefault();
    dbg(`Blocked renderer navigation outside app origin: ${safeHost(event.url)}`);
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
  window.webContents.setWindowOpenHandler((details) => {
    try {
      const grant = authPopupGrants?.takeForOpen(details);
      if (grant) {
        pendingAuthPopups.set(details.frameName, grant);
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { ...AUTH_POPUP_WEB_PREFERENCES } },
        };
      }
      const parsed = new URL(details.url);
      if (!isAllowedRendererLink(parsed.href, getLinkOrigins())) {
        dbg(`Blocked non-HTTPS renderer link: ${parsed.protocol}`);
        return { action: 'deny' };
      }
      void shell
        .openExternal(details.url)
        .catch((error) => dbg(`Could not open renderer link: ${safeErrorMessage(error)}`));
    } catch {
      dbg('Blocked malformed renderer link');
    }
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (child, details) => {
    const grant = pendingAuthPopups.get(details.frameName);
    pendingAuthPopups.delete(details.frameName);
    if (!grant) {
      child.close?.();
      return;
    }
    const guard = (event) => {
      if (isAllowedAuthPopupNavigation(event.url, grant)) return;
      event.preventDefault();
      dbg(`Blocked auth popup navigation: ${safeHost(event.url)}`);
    };
    child.webContents.on('will-navigate', guard);
    child.webContents.on('will-redirect', guard);
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Completion, cancellation and capability disable all release the grant; the
    // closed event is the host-side backstop if the opener never calls revoke.
    child.on?.('closed', () => authPopupGrants?.revoke(grant.id));
  });
}
module.exports = { installRendererNavigation };
