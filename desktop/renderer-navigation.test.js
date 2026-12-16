const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { installRendererNavigation } = require('./renderer-navigation');

test('retains navigation, trusted downloads and current preview-origin boundaries', async () => {
  const webContents = new EventEmitter();
  const downloads = [],
    external = [];
  let popup;
  let origins = new Set(['http://localhost:5200']);
  webContents.downloadURL = (url) => downloads.push(url);
  webContents.setWindowOpenHandler = (handler) => {
    popup = handler;
  };
  installRendererNavigation({
    window: { webContents },
    appOrigin: 'http://localhost:5200',
    apiOrigin: 'http://localhost:3200',
    getLinkOrigins: () => origins,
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
  popup({ url: 'javascript:alert(1)' });
  await new Promise(setImmediate);
  assert.deepEqual(external, ['http://localhost:4200/preview']);
});

test('opens same-origin plugin pages in a sandboxed Electron child window with owner session', async () => {
  const webContents = new EventEmitter();
  const childContents = new EventEmitter();
  const downloads = [];
  const external = [];
  let popup;
  let childPopup;
  let childWindow;
  webContents.downloadURL = (url) => downloads.push(url);
  webContents.setWindowOpenHandler = (handler) => {
    popup = handler;
  };
  childContents.setWindowOpenHandler = (handler) => {
    childPopup = handler;
  };
  childWindow = { webContents: childContents };
  installRendererNavigation({
    window: { webContents },
    appOrigin: 'http://localhost:5200',
    apiOrigin: 'http://localhost:3200',
    getLinkOrigins: () => new Set(['http://localhost:5200', 'https://other.example']),
    shell: { openExternal: async (url) => external.push(url) },
    dbg() {},
  });

  const credential = 'http://localhost:5200/api/plugins/official.paas-easter-egg/credential/v1?threadId=t1';
  assert.deepEqual(popup({ url: credential }), {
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
  });
  assert.deepEqual(external, [], 'must not hand a plugin route to the system browser');

  // Cross-origin plugin routes must never be allowed into an Electron window.
  assert.deepEqual(popup({ url: 'https://other.example/api/plugins/x/credential/v1' }), { action: 'deny' });
  assert.deepEqual(external, ['https://other.example/api/plugins/x/credential/v1']);

  webContents.emit('did-create-window', childWindow);
  const childNavigate = (event, url, isMainFrame = true) => {
    let prevented = false;
    childContents.emit(event, {
      url,
      isMainFrame,
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  };
  assert.equal(childNavigate('will-navigate', 'http://localhost:5200/api/plugins/x/credential/v1'), false);
  assert.equal(childNavigate('will-redirect', 'https://untrusted.invalid/'), true);
  assert.equal(childNavigate('will-navigate', 'https://untrusted.invalid/', false), false);
  assert.deepEqual(childPopup({ url: 'https://docs.example/page' }), { action: 'deny' });
  assert.deepEqual(childPopup({ url: 'http://localhost:5200/api/plugins/x' }), { action: 'deny' });
  assert.deepEqual(external, [
    'https://other.example/api/plugins/x/credential/v1',
    'https://docs.example/page',
  ]);
});
