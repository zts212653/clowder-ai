const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { installStartupAppearance, STARTUP_THEME_CHANNEL } = require('./startup-appearance');
const { loadSettings, saveSettings, desktopSettingsPath } = require('./update-checker');

const origin = 'http://localhost:3003';

function fixture(t, root, dark) {
  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  const mainFrame = { url: origin + '/thread/example' };
  const sent = [];
  const contents = { mainFrame, send: (...args) => sent.push(args), isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false };
  let adopted = false;
  const appearance = installStartupAppearance(
    { app, ipcMain, nativeTheme: { shouldUseDarkColors: dark } },
    root,
    () => (adopted ? window : null),
    origin,
    () => {},
    'win32',
  );
  t.after(() => app.emit('quit'));
  return {
    event: { sender: contents, senderFrame: mainFrame },
    appearance,
    ipcMain,
    sent,
    app,
    adopt: () => {
      adopted = true;
      appearance.requestSavedMode();
    },
    write: (event, mode) => ipcMain.emit(STARTUP_THEME_CHANNEL, event, mode),
  };
}

function dataRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-appearance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('explicit mode wins on restart and only system reads the Windows color', (t) => {
  const settingsDir = dataRoot(t);
  const file = desktopSettingsPath(settingsDir);
  saveSettings(file, { autoCheck: false, startupThemeMode: 'dark' });
  assert.equal(fixture(t, settingsDir, false).appearance.colorMode(), 'dark');
  saveSettings(file, { autoCheck: false, startupThemeMode: 'light' });
  assert.equal(fixture(t, settingsDir, true).appearance.colorMode(), 'light');
  saveSettings(file, { autoCheck: false, startupThemeMode: 'system' });
  assert.equal(fixture(t, settingsDir, true).appearance.colorMode(), 'dark');
  assert.equal(fixture(t, settingsDir, false).appearance.colorMode(), 'light');
});

test('missing, malformed, unreadable or invalid local settings use light', (t) => {
  const root = dataRoot(t);
  const file = desktopSettingsPath(root);
  assert.equal(fixture(t, root, true).appearance.colorMode(), 'light');
  fs.writeFileSync(file, '{ malformed');
  assert.equal(fixture(t, root, true).appearance.colorMode(), 'light');
  saveSettings(file, { startupThemeMode: { raw: 'dark' } });
  assert.equal(fixture(t, root, true).appearance.colorMode(), 'light');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(fixture(t, root, true).appearance.colorMode(), 'light');
});

test('only the adopted trusted main frame can remember one valid local mode', (t) => {
  const root = dataRoot(t);
  const file = desktopSettingsPath(root);
  saveSettings(file, { autoCheck: false, etag: 'cached' });
  const f = fixture(t, root, false);
  f.write(f.event, 'dark');
  assert.equal(loadSettings(file).startupThemeMode, undefined);
  f.adopt();
  assert.deepEqual(f.sent, [[STARTUP_THEME_CHANNEL]]);
  f.write({ ...f.event, sender: {} }, 'dark');
  f.write({ ...f.event, senderFrame: { url: origin } }, 'dark');
  const oldUrl = f.event.senderFrame.url;
  f.event.senderFrame.url = 'https://example.invalid/';
  f.write(f.event, 'dark');
  f.event.senderFrame.url = oldUrl;
  f.write(f.event, { theme: 'dark' });
  assert.equal(loadSettings(file).startupThemeMode, undefined);
  f.write(f.event, 'dark');
  const stored = loadSettings(file);
  assert.equal(stored.startupThemeMode, 'dark');
  assert.equal(stored.autoCheck, false);
  assert.equal(stored.etag, 'cached');
  saveSettings(file, { ...stored, autoCheck: true });
  const mtime = fs.statSync(file).mtimeMs;
  f.write(f.event, 'dark');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(loadSettings(file).autoCheck, true);
  assert.equal(fixture(t, root, false).appearance.colorMode(), 'dark');
  f.app.emit('quit');
  assert.equal(f.ipcMain.listenerCount(STARTUP_THEME_CHANNEL), 0);
});

function renderer({ appWindow = true, top = true, raw, onSend }) {
  const ipcRenderer = new EventEmitter();
  ipcRenderer.send = onSend;
  const localStorage = {
    getItem(key) {
      if (key === 'cat-cafe:shell-presentation') return 'v2';
      assert.equal(key, 'clowder-proto3:tweaks');
      if (raw instanceof Error) throw raw;
      return raw;
    },
    setItem() {
      assert.fail('the theme preload must only read the existing preference');
    },
  };
  const window = { localStorage, location: { origin: appWindow ? origin : 'file://' } };
  window.top = top ? window : {};
  let bridge;
  const contextBridge = {
    exposeInMainWorld: (_name, value) => {
      bridge = value;
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8'), {
    window,
    require: () => ({ ipcRenderer, contextBridge }),
    process: { platform: 'win32', argv: [`--cat-cafe-app-origin=${origin}`] },
    console: { info() {}, warn() {} },
  });
  return { bridge, ipcRenderer };
}

test('trusted preload migrates a saved choice only on the adoption signal', (t) => {
  const root = dataRoot(t);
  const f = fixture(t, root, false);
  const r = renderer({
    raw: '{"theme":"dark","compact":true}',
    onSend: (...args) => f.ipcMain.emit(args[0], f.event, args[1]),
  });
  assert.equal(f.appearance.colorMode(), 'light');
  assert.equal(fs.existsSync(desktopSettingsPath(root)), false);
  f.adopt();
  r.ipcRenderer.emit(...f.sent[0]);
  assert.equal(fixture(t, root, false).appearance.colorMode(), 'dark');
  r.bridge.rememberStartupTheme('light');
  assert.equal(fixture(t, root, true).appearance.colorMode(), 'light');
});

test('no migration from a subframe, local page, missing, malformed or blocked browser storage', () => {
  for (const args of [
    { top: false, raw: '{"theme":"dark"}' },
    { appWindow: false, raw: '{"theme":"dark"}' },
    { raw: null },
    { raw: 'invalid JSON' },
    { raw: '{"theme":"invalid"}' },
    { raw: new Error('storage unavailable') },
  ]) {
    const r = renderer({ ...args, onSend: () => assert.fail('unexpected IPC') });
    r.ipcRenderer.emit(STARTUP_THEME_CHANNEL);
    if (args.top === false || args.appWindow === false) assert.equal(r.bridge.rememberStartupTheme, undefined);
    else r.bridge.rememberStartupTheme({ theme: 'dark' });
  }
});

test('both existing appearance actions mirror only after a successful preference write', () => {
  const pdlRoot = path.join(__dirname, '../packages/web/public');
  const core = fs.readFileSync(path.join(pdlRoot, 'pdl/engine/core.js'), 'utf8');
  const settings = fs.readFileSync(path.join(pdlRoot, 'pdl-app/appearance.js'), 'utf8');
  const source =
    core.match(/^const store = \{[\s\S]+?^\};/m)[0] +
    settings.slice(settings.indexOf('function saveTheme()'), settings.indexOf('  CHANGES.layoutPick'));
  const writes = [];
  const pushed = [];
  const S = { tweaks: { theme: 'system' } };
  let writable = false;
  const hooks = {};
  const actions = {};
  vm.runInNewContext(source, {
    window: { desktopBridge: { rememberStartupTheme: (value) => pushed.push(value) } },
    localStorage: {
      setItem(key, value) {
        assert.equal(key, 'clowder-proto3:tweaks');
        if (!writable) throw new Error('storage unavailable');
        writes.push(JSON.parse(value).theme);
      },
    },
    S,
    SET_AFTER: hooks,
    A: actions,
    stIsDark: () => false,
    applyThemeVals() {},
    render() {},
  });
  hooks['s.tweaks.theme']();
  actions.themeFlip();
  assert.deepEqual(pushed, []);
  writable = true;
  S.tweaks.theme = 'system';
  hooks['s.tweaks.theme']();
  actions.themeFlip();
  assert.deepEqual(writes, ['system', 'dark']);
  assert.deepEqual(pushed, writes);
});
