const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runInNewContext } = require('node:vm');
const { showVisibleRenderer } = require('./visible-renderer');
function createWindow() {
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.webContents.isDestroyed = () => false;
  window.loadURL = () => Promise.resolve();
  return window;
}
test('does not report visibility when loadURL or did-finish-load completes', async () => {
  const window = createWindow();
  let visible = false;
  const wait = showVisibleRenderer({
    window,
    url: 'http://fixture.invalid/',
    onVisible: () => {
      visible = true;
    },
  });
  window.webContents.emit('did-finish-load');
  await new Promise(setImmediate);
  assert.equal(visible, false);
  window.emit('ready-to-show');
  await wait;
  assert.equal(visible, true);
  assert.equal(window.listenerCount('closed'), 0);
});
for (const event of ['closed', 'render-process-gone', 'did-fail-load'])
  test(`rejects an early renderer ${event}`, async () => {
    const window = createWindow();
    let visible = false;
    const wait = showVisibleRenderer({
      window,
      url: 'http://fixture.invalid/',
      onVisible: () => {
        visible = true;
      },
    });
    if (event === 'closed') window.emit(event);
    else window.webContents.emit(event, {}, -102, 'private error', 'private URL', true);
    await assert.rejects(wait, /Renderer/);
    assert.equal(visible, false);
    assert.equal(window.listenerCount('ready-to-show'), 0);
  });
test('ignores subframe failure and bounds a renderer that never becomes visible', async () => {
  const window = createWindow();
  const wait = showVisibleRenderer({
    window,
    url: 'http://fixture.invalid/',
    onVisible: () => assert.fail('Not visible'),
    timeoutMs: 10,
  });
  window.webContents.emit('did-fail-load', {}, -102, '', '', false);
  await assert.rejects(wait, /did not become visible/);
});
test('observes loadURL rejection without waiting for a native dialog', async () => {
  const window = createWindow();
  window.loadURL = async () => {
    throw new Error('controlled load failure');
  };
  await assert.rejects(
    showVisibleRenderer({ window, url: 'http://fixture.invalid/', onVisible: () => {} }),
    /controlled load failure/,
  );
});
for (const early of [true, false])
  test(`cancellation prevents a late visible frame (early=${early})`, async () => {
    const window = createWindow(),
      controller = new AbortController();
    let loads = 0;
    window.loadURL = () => {
      loads++;
      return Promise.resolve();
    };
    if (early) controller.abort(new Error('controlled quit'));
    const wait = showVisibleRenderer({
      window,
      url: 'http://fixture.invalid/',
      signal: controller.signal,
      onVisible: () => assert.fail('Cancelled window was shown'),
    });
    if (!early) controller.abort(new Error('controlled quit'));
    window.emit('ready-to-show');
    await assert.rejects(wait, /controlled quit/);
    assert.equal(loads, early ? 0 : 1);
    assert.equal(window.listenerCount('ready-to-show'), 0);
  });

test('startup splash is hidden until it can show its local frame, then replays the latest phase', async () => {
  const { createStartupSplash } = require('./visible-renderer');
  const events = [];
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.webContents.isDestroyed = () => false;
  window.webContents.send = (...args) => events.push(args);
  window.loadFile = async () => {};
  window.center = () => {};
  window.show = () => events.push('show');
  window.isDestroyed = () => false;
  const splash = createStartupSplash(
    function FixtureWindow(options) {
      assert.equal(options.show, false);
      assert.equal(options.backgroundColor, '#fffbf6');
      return window;
    },
    'http://127.0.0.1:51101',
    { getStatus: () => ({ stage: 'services', notice: '' }), onVisible: () => events.push('visible') },
  );
  assert.equal(splash, window);
  assert.deepEqual(events, []);
  window.webContents.emit('did-finish-load');
  window.emit('ready-to-show');
  await new Promise(setImmediate);
  assert.deepEqual(events, [['splash-status', { stage: 'services', notice: '' }], 'show', 'visible']);
});

test('a failed local splash stays hidden until the recovery document paints', async () => {
  const { createStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  const events = [];
  const failure = new Error('fixture missing splash');
  let paintRecovery;
  window.isDestroyed = () => false;
  window.center = () => {};
  window.show = () => events.push('show');
  window.loadFile = async () => {
    throw failure;
  };
  window.loadURL = async (url) => {
    assert.match(decodeURIComponent(url), />正在准备工作区</);
    events.push('load-recovery');
  };
  window.webContents.executeJavaScript = () =>
    new Promise((resolve) => {
      paintRecovery = resolve;
    });
  createStartupSplash(
    function FixtureWindow() {
      return window;
    },
    'http://127.0.0.1:51101',
    {
      onError: (err) => assert.equal(err, failure),
      onVisible: () => events.push('visible'),
      onFatal: (err) => assert.fail(err),
    },
  );
  window.emit('ready-to-show');
  await new Promise(setImmediate);
  assert.deepEqual(events, ['load-recovery']);
  paintRecovery();
  await new Promise(setImmediate);
  assert.deepEqual(events, ['load-recovery', 'show', 'visible']);
});

test('closing a pending splash does not start recovery or report failure', async () => {
  const { createStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  const events = [];
  let rejectLoad;
  window.center = () => {};
  window.isDestroyed = () => false;
  window.webContents.isDestroyed = () => false;
  window.loadFile = () =>
    new Promise((_resolve, reject) => {
      rejectLoad = reject;
    });
  window.loadURL = async () => {
    events.push('load-fallback');
    throw new Error('Object has been destroyed');
  };
  createStartupSplash(
    function FixtureWindow() {
      return window;
    },
    'http://127.0.0.1:51101',
    {
      onFatal: () => events.push('fatal'),
    },
  );
  window.emit('close');
  rejectLoad(new Error('native navigation cancelled during close'));
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
});

test('a pending local splash shows the current stage and notice in its visible fallback', async () => {
  const { createStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  const events = [];
  window.center = () => {};
  window.isDestroyed = () => false;
  window.webContents.isDestroyed = () => false;
  window.loadFile = () => new Promise(() => {});
  let fallbackHtml;
  window.loadURL = async (url) => {
    fallbackHtml = decodeURIComponent(url);
    events.push('load-fallback');
  };
  window.webContents.executeJavaScript = async () => events.push('paint-fallback');
  window.show = () => events.push('show');
  createStartupSplash(
    function FixtureWindow() {
      return window;
    },
    'http://127.0.0.1:51101',
    { timeoutMs: 5 },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(events, ['load-fallback', 'paint-fallback', 'show']);
  assert.match(fallbackHtml, />正在准备工作区</);
  assert.doesNotMatch(fallbackHtml, /启动画面未能加载/);
  assert.match(fallbackHtml, /class="progress"/);
  const status = { textContent: '' };
  const detail = { textContent: '' };
  const notice = { textContent: '', hidden: true };
  let updateStatus;
  let showSlowHint;
  let failureShown = false;
  const script = [...fallbackHtml.matchAll(/<script>(.*?)<\/script>/gs)].at(-1)[1];
  runInNewContext(script, {
    document: {
      getElementById: (id) => ({ status, detail, notice })[id],
      body: {
        classList: {
          add: (name) => {
            failureShown = name === 'failed';
          },
        },
      },
    },
    window: {
      desktopBridge: {
        onStatus: (handler) => {
          updateStatus = handler;
        },
      },
    },
    setTimeout(callback, delay) {
      assert.equal(delay, 12_000);
      showSlowHint = callback;
      return 1;
    },
    clearTimeout(id) {
      assert.equal(id, 1);
      showSlowHint = undefined;
    },
  });
  updateStatus({ stage: 'storage', notice: '' });
  assert.equal(status.textContent, '正在连接本地存储');
  const temporaryStorage = 'Redis 不可用，已按你的选择使用临时内存存储（重启后数据不会保留）';
  updateStatus({ stage: 'services', notice: temporaryStorage });
  assert.equal(status.textContent, '正在启动本地服务');
  assert.equal(notice.textContent, temporaryStorage);
  assert.equal(notice.hidden, false);
  showSlowHint();
  assert.equal(detail.textContent, '这次启动较慢，完成后会自动打开工作区。');
  updateStatus({ stage: 'interface', notice: temporaryStorage });
  assert.equal(status.textContent, '正在打开工作区');
  assert.equal(notice.textContent, temporaryStorage);
  updateStatus({ stage: 'failed', notice: temporaryStorage });
  assert.equal(status.textContent, '启动失败');
  assert.equal(detail.textContent, '请在启动提示中查看日志或选择恢复操作。');
  assert.equal(showSlowHint, undefined);
  assert.equal(failureShown, true);
});

test('waits for startup splash show before allowing synchronous preflight', async () => {
  const { waitForStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  window.isDestroyed = () => false;
  window.isVisible = () => false;
  const controller = new AbortController();
  const events = [];
  const preflight = waitForStartupSplash(window, controller.signal).then(() => events.push('preflight'));
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
  events.push('splash-show');
  window.emit('show');
  await preflight;
  assert.deepEqual(events, ['splash-show', 'preflight']);
  assert.equal(window.listenerCount('show'), 0);
});

test('the stored dark mode reaches the window, local splash and missing-file fallback', async () => {
  const { createHiddenMainWindow, createStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  window.center = () => {};
  window.isDestroyed = () => false;
  window.webContents.isDestroyed = () => false;
  window.webContents.executeJavaScript = async () => {};
  let localOptions;
  let fallback;
  let splashOptions;
  window.loadFile = async (_file, options) => {
    localOptions = options;
    throw new Error('missing local splash');
  };
  window.loadURL = async (url) => {
    fallback = decodeURIComponent(url);
  };
  window.show = () => {};
  await new Promise((resolve, reject) => {
    createStartupSplash(
      function Fixture(options) {
        splashOptions = options;
        return window;
      },
      'http://localhost:3004',
      {
        colorMode: 'dark',
        onVisible: resolve,
        onFatal: reject,
      },
    );
  });
  const main = createHiddenMainWindow(
    function Fixture(options) {
      return options;
    },
    'http://localhost:3004',
    'http://localhost:3003',
    'dark',
  );
  assert.equal(splashOptions.backgroundColor, '#181715');
  assert.equal(main.backgroundColor, '#181715');
  assert.deepEqual(localOptions, { hash: 'dark' });
  assert.match(fallback, /<\/html>#dark$/);
});

test('bounds the splash wait and releases it immediately on shutdown', async () => {
  const { waitForStartupSplash } = require('./visible-renderer');
  const window = createWindow();
  window.isDestroyed = () => false;
  window.isVisible = () => false;
  const controller = new AbortController();
  await Promise.all([
    waitForStartupSplash(window, controller.signal, 5),
    new Promise((resolve) => setTimeout(resolve, 15)),
  ]);
  assert.equal(window.listenerCount('show'), 0);

  const quitting = waitForStartupSplash(window, controller.signal);
  assert.equal(window.listenerCount('show'), 1);
  controller.abort();
  await quitting;
  assert.equal(window.listenerCount('show'), 0);
});
