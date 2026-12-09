const {
  isAllowedAuthPopupNavigation,
  isAllowedRendererLink,
  isAllowedRendererDownload,
  isTrustedAuthPopup,
} = require('./renderer-link-policy');
const { isExpectedOrigin } = require('./update-prompt-controller');
const { safeErrorMessage, safeHost } = require('./update-network-diagnostics');

const AUTH_POPUP_WEB_PREFERENCES = Object.freeze({
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
});

function referrerOrigin(details) {
  try {
    return new URL(details?.referrer?.url).origin;
  } catch {
    return undefined;
  }
}

/** Keep renderer navigation policy separate from the desktop startup lifecycle. */
function installRendererNavigation({ window, appOrigin, apiOrigin, getLinkOrigins, shell, dbg }) {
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
      if (isTrustedAuthPopup(details, { appOrigin, linkOrigins: getLinkOrigins() })) {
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
    const navigation = { openerOrigin: referrerOrigin(details), linkOrigins: getLinkOrigins() };
    const guard = (event) => {
      if (isAllowedAuthPopupNavigation(event.url, navigation)) return;
      event.preventDefault();
      dbg(`Blocked auth popup navigation: ${safeHost(event.url)}`);
    };
    child.webContents.on('will-navigate', guard);
    child.webContents.on('will-redirect', guard);
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}
module.exports = { installRendererNavigation };
