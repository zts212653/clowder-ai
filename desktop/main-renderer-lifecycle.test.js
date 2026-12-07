const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createDesktopTrayResult } = require('./desktop-update-menu');
const { createHiddenMainWindow, showVisibleRenderer } = require('./visible-renderer');
const { createWindowRecoveryController, installMainWindowLifecycle } = require('./window-recovery');

function mainWindowFixture({
  withSplash = false,
  assertServices = () => {},
  useVisibleRenderer = false,
  url,
  navigate,
  entryTiming,
  pendingUpdate = false,
  loadEntryObserver = () => {
    throw new Error('unexpected QA observer load');
  },
  ready = false,
  isQuitting = false,
  platform = 'win32',
} = {}) {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const start = source.indexOf('function getPresentableMainWindow()');
  const end = source.indexOf('const shutdown =', start);
  assert.ok(start >= 0 && end > start, 'main window factory must exist');
  const webContents = new EventEmitter();
  let receiveHeaders;
  let sendHeaders;
  let currentUrl = 'about:blank';
  let bypass = false;
  let debuggerAttached = false;
  webContents.id = 1;
  webContents.getURL = () => currentUrl;
  webContents.isDestroyed = () => false;
  webContents.debugger = {
    attach: () => {
      debuggerAttached = true;
    },
    isAttached: () => debuggerAttached,
    detach: () => {
      debuggerAttached = false;
    },
    async sendCommand(method, params) {
      if (method === 'Network.setBypassServiceWorker') bypass = params.bypass;
      if (method === 'Page.navigate') {
        assert.equal(bypass, true);
        await window.loadURL(params.url);
      }
      return {};
    },
  };
  webContents.session = {
    webRequest: {
      onBeforeSendHeaders: (filter, listener) => {
        sendHeaders = filter ? listener : null;
      },
      onHeadersReceived: (filter, listener) => {
        receiveHeaders = filter ? listener : null;
      },
    },
  };
  const events = [];
  const recoveries = [];
  let invalidations = 0;
  let window;
  const startupTimeline = { runPhase: (_name, action) => action(), mark() {} };
  const context = vm.createContext({
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super();
        this.webContents = webContents;
        window = this;
      }
      setMenu() {}
      loadURL(url) {
        if (url === 'about:blank') return;
        events.push({ name: 'loadURL', url });
        const details = { url, webContentsId: 1, resourceType: 'mainFrame' };
        sendHeaders?.({ ...details, requestHeaders: {} }, ({ requestHeaders }) => {
          assert.equal(requestHeaders['x-clowder-desktop-probe'], '1');
        });
        const receive = (responseHeaders, statusCode = 200) => {
          let cancelled;
          receiveHeaders?.({ ...details, responseHeaders, statusCode }, (response) => {
            cancelled = response.cancel;
          });
          if (cancelled) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
          currentUrl = url;
        };
        if (navigate) {
          return navigate(url).then(({ responseHeaders, statusCode }) => {
            receive(responseHeaders, statusCode);
            this.emit('ready-to-show');
          });
        }
        receive({ 'x-clowder-desktop-startup-id': ['owned-fixture'] });
      }
      show() {
        events.push({ name: 'show' });
      }
      focus() {}
      isMinimized() {
        return false;
      }
      isDestroyed() {
        return false;
      }
      destroy() {
        this.emit('closed');
      }
    },
    path,
    __dirname,
    process: { env: { CLOWDER_QA_ENTRY_TIMING: entryTiming } },
    require: loadEntryObserver,
    API_ORIGIN: 'http://localhost:3200',
    APP_ORIGIN: 'http://localhost:5200',
    APP_URL: url ?? 'http://localhost:5200',
    installRendererNavigation() {},
    shell: {},
    dbg() {},
    installMainWindowLifecycle: (options) => installMainWindowLifecycle({ ...options, platform }),
    lifecycle: (name, details) => events.push({ name, details }),
    updatePrompt: {
      markRendererUnavailable: () => invalidations++,
      presentPending() {
        if (pendingUpdate) window.show();
        return pendingUpdate;
      },
    },
    startupTimeline,
    createHiddenMainWindow,
    showVisibleRenderer: useVisibleRenderer ? showVisibleRenderer : async () => {},
    createVersionedRendererUrl: (url) => url,
    app: { getVersion: () => 'fixture' },
    startupController: new AbortController(),
    services: { assertStartupProcessesRunning: assertServices, webStartupId: 'owned-fixture' },
    mainWindow: null,
    mainWindowPresentable: false,
    startupAppearance: { colorMode: () => 'dark', requestSavedMode: () => events.push({ name: 'theme-requested' }) },
    splashWindow: withSplash ? { isDestroyed: () => false, close: () => events.push({ name: 'splash-closed' }) } : null,
    getWindowRecoveryState: () => ({
      phase: ready ? 'ready' : 'starting',
      isQuitting,
      mainWindow: vm.runInContext('getPresentableMainWindow()', context),
    }),
    reloadInterface: (window, options) => recoveries.push({ window, options }),
    reopenMainWindow: () => {},
  });
  return {
    events,
    recoveries,
    webContents,
    startupTimeline,
    start: () => vm.runInContext(`${source.slice(start, end)}\ncreateMainWindow();`, context),
    signalFirstFrame: () => window?.emit('ready-to-show'),
    invalidations: () => invalidations,
    publishedWindow: () => vm.runInContext('getPresentableMainWindow()', context),
  };
}

test('only an explicit QA startup samples the owned main renderer on the existing timeline', async () => {
  for (const [entryTiming, pendingUpdate] of [
    [undefined, false],
    ['0', false],
    ['1', false],
    ['1', true],
  ]) {
    const calls = [];
    const fixture = mainWindowFixture({
      useVisibleRenderer: true,
      entryTiming,
      pendingUpdate,
      loadEntryObserver(id) {
        assert.equal(id, './startup-plugin-entries');
        return {
          startOnce: (window, origin, timeline) => {
            assert.ok(fixture.events.some(({ name }) => name === 'show'));
            calls.push({ window, origin, timeline });
          },
        };
      },
    });
    const starting = fixture.start();
    await new Promise(setImmediate);
    assert.equal(calls.length, 0);
    fixture.signalFirstFrame();
    await starting;
    assert.equal(calls.length, entryTiming === '1' ? 1 : 0);
    if (calls.length) {
      assert.equal(calls[0].window, fixture.publishedWindow());
      assert.equal(calls[0].origin, 'http://localhost:5200');
      assert.equal(calls[0].timeline, fixture.startupTimeline);
    }
  }
});

test('late IPv6 Web response cannot present a window while the verified IPv4 Web is still alive', async (t) => {
  const owned = http.createServer((_request, response) => {
    response.setHeader('x-clowder-desktop-startup-id', 'owned-fixture');
    response.end('owned');
  });
  await new Promise((resolve) => owned.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => owned.close(resolve)));
  const { port } = owned.address();
  const foreign = http.createServer((_request, response) => response.end('foreign'));
  await new Promise((resolve, reject) => foreign.once('error', reject).listen(port, '::1', resolve));
  t.after(() => new Promise((resolve) => foreign.close(resolve)));
  const fixture = mainWindowFixture({
    useVisibleRenderer: true,
    url: `http://localhost:${port}`,
    navigate: async () => {
      const response = await fetch(`http://[::1]:${port}/`);
      assert.equal(await response.text(), 'foreign');
      return { responseHeaders: {}, statusCode: response.status };
    },
  });
  await assert.rejects(fixture.start(), { code: 'DESKTOP_PORT_CONFLICT' });
  assert.equal(fixture.publishedWindow(), null);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'owned');
  assert.equal(await (await fetch(`http://[::1]:${port}/`)).text(), 'foreign');
});

test('keeps the startup surface until the owned main window is shown', async () => {
  const fixture = mainWindowFixture({ useVisibleRenderer: true, withSplash: true });
  const started = fixture.start();
  await new Promise(setImmediate);
  assert.deepEqual(
    fixture.events.map(({ name }) => name),
    ['loadURL'],
  );
  fixture.signalFirstFrame();
  await started;
  assert.deepEqual(
    fixture.events.map(({ name }) => name),
    ['loadURL', 'show', 'splash-closed', 'theme-requested'],
  );
});

test('the actual main window invalidates update readiness when its renderer exits', async () => {
  const { start, invalidations, webContents, events } = mainWindowFixture();
  await start();
  assert.equal(invalidations(), 0);
  const details = { reason: 'crashed', exitCode: 7 };
  webContents.emit('render-process-gone', {}, details);
  assert.equal(invalidations(), 1);
  assert.deepEqual(events, [{ name: 'renderer-process-gone', details }]);
  webContents.emit('did-navigate');
  assert.equal(invalidations(), 2);
});

test('a renderer exit after Windows startup offers recovery for the existing main window', async () => {
  const { start, recoveries, webContents, publishedWindow, signalFirstFrame } = mainWindowFixture({
    ready: true,
    useVisibleRenderer: true,
  });
  const startup = start();
  await new Promise(setImmediate);
  signalFirstFrame();
  await startup;
  webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -36861 });
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].window, publishedWindow());
  assert.equal(recoveries[0].options.rendererExited, true);
});

test('a renderer exit while starting, quitting, or on another platform does not open Windows recovery', async () => {
  for (const state of [{ ready: false }, { ready: true, isQuitting: true }, { ready: true, platform: 'darwin' }]) {
    const { start, recoveries, webContents, signalFirstFrame } = mainWindowFixture({
      ...state,
      useVisibleRenderer: true,
    });
    const startup = start();
    await new Promise(setImmediate);
    signalFirstFrame();
    await startup;
    webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 7 });
    assert.equal(recoveries.length, 0);
  }
});

test('the actual main window records a fatal React render from its main frame', async () => {
  const { start, webContents, events } = mainWindowFixture();
  await start();
  webContents.mainFrame = {};
  const message = '[clowder:renderer-fatal] TypeError: broken view\n    at render';
  webContents.emit('console-message', { frame: {}, level: 'error', message });
  webContents.emit('console-message', { frame: webContents.mainFrame, level: 'error', message: 'ordinary error' });
  webContents.emit('console-message', { frame: webContents.mainFrame, level: 'error', message });
  assert.deepEqual(events, [{ name: 'renderer-fatal', details: { error: 'TypeError: broken view\n    at render' } }]);
});

test('second launch and tray cannot show the pending renderer', async () => {
  const { start, events, signalFirstFrame, publishedWindow } = mainWindowFixture({ useVisibleRenderer: true });
  let phase = 'starting';
  let splashShown = 0;
  const recovery = createWindowRecoveryController({
    getState: () => ({
      phase,
      mainWindow: publishedWindow(),
      splashWindow: {
        isDestroyed: () => false,
        isMinimized: () => false,
        show: () => splashShown++,
        focus() {},
      },
    }),
    dbg() {},
  });
  const { tray } = createDesktopTrayResult({
    platform: 'win32',
    Tray: class extends EventEmitter {
      setToolTip() {}
      setContextMenu() {}
    },
    Menu: { buildFromTemplate: (template) => template },
    getMainWindow: publishedWindow,
  });
  const startup = start();
  await new Promise(setImmediate);
  recovery.handleSecondInstance([], {});
  tray.emit('double-click');
  const beforeFirstFrame = events.map(({ name }) => name);
  signalFirstFrame();
  await startup;
  assert.deepEqual(beforeFirstFrame, ['loadURL']);
  assert.equal(splashShown, 1);
  assert.ok(publishedWindow());
  assert.equal(publishedWindow().webContents.debugger.isAttached(), false);

  phase = 'ready';
  recovery.handleSecondInstance([], {});
  tray.emit('double-click');
  assert.deepEqual(
    events.map(({ name }) => name),
    ['loadURL', 'show', 'theme-requested', 'show', 'show'],
  );
});

for (const afterNavigation of [false, true]) {
  test(`rejects a renderer handoff after service exit (after navigation: ${afterNavigation})`, async () => {
    let exited = !afterNavigation;
    const { start, events, signalFirstFrame } = mainWindowFixture({
      useVisibleRenderer: true,
      assertServices: () => {
        if (exited) throw new Error('owned Web exited');
      },
    });
    const startup = start();
    if (afterNavigation) await new Promise(setImmediate);
    exited = true;
    signalFirstFrame();
    await assert.rejects(startup, /owned Web exited/);
    assert.deepEqual(
      events.map(({ name }) => name),
      afterNavigation ? ['loadURL'] : [],
    );
  });
}
