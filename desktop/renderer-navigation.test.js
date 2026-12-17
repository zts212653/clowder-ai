const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createAuthPopupGrantStore } = require('./renderer-link-policy');
const { installRendererNavigation } = require('./renderer-navigation');

test('retains navigation, trusted downloads and current preview-origin boundaries', async () => {
  const webContents = new EventEmitter();
  const downloads = [],
    external = [];
  let popup;
  let origins = new Set(['http://localhost:5200']);
  const authPopupGrants = createAuthPopupGrantStore();
  webContents.downloadURL = (url) => downloads.push(url);
  webContents.setWindowOpenHandler = (handler) => {
    popup = handler;
  };
  installRendererNavigation({
    window: { webContents },
    appOrigin: 'http://localhost:5200',
    apiOrigin: 'http://localhost:3200',
    getLinkOrigins: () => origins,
    authPopupGrants,
    shell: {
      openExternal: async (url) => {
        external.push(url);
      },
    },
    dbg() {},
  });
  const navigate = (event, url, isMainFrame = true) => {
    let prevented = false;
    webContents.emit(event, {
      url,
      isMainFrame,
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  };
  assert.equal(navigate('will-navigate', 'http://localhost:5200/settings'), false);
  assert.equal(navigate('will-redirect', 'https://untrusted.invalid/'), true);
  assert.equal(navigate('will-navigate', 'https://frame.invalid/', false), false);
  assert.equal(navigate('will-navigate', 'http://localhost:3200/uploads/example.html'), true);
  assert.deepEqual(downloads, ['http://localhost:3200/uploads/example.html']);
  assert.deepEqual(popup({ url: 'http://localhost:4200/preview' }), { action: 'deny' });
  assert.equal(external.length, 0);
  origins = new Set([...origins, 'http://localhost:4200']);
  assert.deepEqual(popup({ url: 'http://localhost:4200/preview' }), { action: 'deny' });
  assert.deepEqual(popup({ url: 'javascript:alert(1)' }), { action: 'deny' });
  await new Promise(setImmediate);
  assert.deepEqual(external, ['http://localhost:4200/preview']);

  // Auth popups need an explicit capability grant for the exact opener, callback
  // origin and destinations; arbitrary loopback ports and window names are denied.
  const unusedGrant = authPopupGrants.register({
    windowName: 'collective-human-auth',
    openerOrigin: 'http://localhost:5201',
    callbackOrigin: 'http://localhost:5202',
    destinations: ['https://github.com'],
  });
  assert.deepEqual(
    popup({ url: 'about:blank', frameName: 'collective-human-auth', referrer: { url: 'http://localhost:5202/' } }),
    { action: 'deny' },
    'an unregistered opener port must not open a popup',
  );
  assert.equal(authPopupGrants.revoke(unusedGrant.id), true);
  const authGrant = authPopupGrants.register({
    windowName: 'collective-human-auth',
    openerOrigin: 'http://localhost:5201',
    callbackOrigin: 'http://localhost:5201',
    destinations: ['https://github.com'],
  });
  assert.deepEqual(
    popup({ url: 'about:blank', frameName: 'collective-human-auth', referrer: { url: 'https://evil.example/' } }),
    { action: 'deny' },
  );
  assert.deepEqual(
    popup({ url: 'about:blank', frameName: 'ordinary', referrer: { url: 'http://localhost:5201/collective' } }),
    { action: 'deny' },
  );

  const childContents = new EventEmitter();
  let childPopup;
  childContents.setWindowOpenHandler = (handler) => {
    childPopup = handler;
  };
  const child = new EventEmitter();
  child.webContents = childContents;
  assert.deepEqual(
    popup({ url: 'about:blank', frameName: 'collective-human-auth', referrer: { url: 'http://localhost:5201/' } }),
    {
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
      },
    },
  );
  webContents.emit('did-create-window', child, {
    frameName: 'collective-human-auth',
    referrer: { url: 'http://localhost:5201/' },
  });
  const navigateChild = (event, url) => {
    let prevented = false;
    childContents.emit(event, {
      url,
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  };
  assert.equal(navigateChild('will-navigate', 'https://github.com/login/oauth/authorize'), false);
  assert.equal(navigateChild('will-redirect', 'http://localhost:5201/?providerConfigured=1'), false);
  assert.equal(
    navigateChild('will-redirect', 'http://localhost:5202/?providerConfigured=1'),
    true,
    'a sibling loopback port must not receive the auth callback',
  );
  assert.equal(navigateChild('will-navigate', 'https://evil.example/'), true);
  assert.deepEqual(childPopup({ url: 'https://github.com/' }), { action: 'deny' });
  assert.equal(authPopupGrants.activeCount(), 0, 'the grant is consumed when the popup opens');
  child.emit('closed');
  assert.equal(authPopupGrants.activeCount(), 0);
  // A grant not attached to any created window is revoked by the capability/timer.
  assert.equal(authPopupGrants.revoke(authGrant.id), false);
});
