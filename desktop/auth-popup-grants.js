const { createAuthPopupGrantStore } = require('./renderer-link-policy');

const authPopupGrants = createAuthPopupGrantStore();

function getAuthPopupGrants() {
  return authPopupGrants;
}

/**
 * Wire the narrow renderer -> desktop grant bridge. Only the main app window's
 * app origin may register or revoke a grant; the generic shell never guesses a
 * capability's popup names, origins or destinations.
 */
function installAuthPopupGrantBridge({ ipcMain, getMainWindow, appOrigin }) {
  const isTrustedSender = (event) => {
    const window = getMainWindow();
    if (!window || event.sender !== window.webContents) return false;
    try {
      return new URL(event.senderFrame?.url).origin === appOrigin;
    } catch {
      return false;
    }
  };
  ipcMain.handle('desktop-auth-popup:register', (event, input) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted auth popup sender');
    return authPopupGrants.register(input);
  });
  ipcMain.handle('desktop-auth-popup:revoke', (event, id) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted auth popup sender');
    return authPopupGrants.revoke(id);
  });
}

module.exports = { getAuthPopupGrants, installAuthPopupGrantBridge };
