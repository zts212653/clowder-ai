const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createStartupSplashStatus } = require('./startup-splash-status');
const { createStartupSplash } = require('./visible-renderer');

const runtime = { redisPort: 19399, apiPort: 19304, frontendPort: 19303 };

test('projects instance ports and keeps the real failed step during cancellation and replay', () => {
  const sent = [];
  let window;
  const status = createStartupSplashStatus(() => window, runtime);
  assert.deepEqual(
    status.getStatus().services.map(({ name, port }) => [name, port]),
    [
      ['Redis', 19399],
      ['Web', 19303],
      ['API', 19304],
    ],
  );
  status.serviceCallbacks.onStartupService('Redis', 'ready');
  status.serviceCallbacks.onStartupStage('services', 'notice');
  status.serviceCallbacks.onStartupService('API', 'failed', '端口归属校验未通过');
  status.serviceCallbacks.onStartupService('Web', 'cancelled');
  status.serviceCallbacks.onStartupStage('failed');
  window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, snapshot) => sent.push([channel, snapshot]),
    },
  };
  status.serviceCallbacks.onStartupStage();
  assert.equal(sent[0][0], 'splash-status');
  assert.equal(sent[0][1].stage, 'failed');
  assert.equal(sent[0][1].notice, 'notice');
  assert.equal(sent[0][1].failureStep, 'API · 端口 19304 · 端口归属校验未通过');
  assert.deepEqual(
    sent[0][1].services.map(({ state }) => state),
    ['ready', 'cancelled', 'failed'],
  );
});

test('replays the latest service states after the local splash loads', () => {
  const sent = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (channel, snapshot) => sent.push([channel, snapshot]),
  });
  let window;
  const status = createStartupSplashStatus(() => window, runtime);
  status.serviceCallbacks.onStartupService('Redis', 'starting');
  status.serviceCallbacks.onStartupService('Redis', 'ready');
  window = createStartupSplash(
    function SplashWindow() {
      return Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => false,
        async loadFile() {},
        center() {},
        show() {},
      });
    },
    'http://localhost:19304',
    { getStatus: status.getStatus },
  );
  contents.emit('did-finish-load');
  window.emit('ready-to-show');
  assert.deepEqual(sent, [['splash-status', status.getStatus()]]);
});

test('preflight failure identifies its phase and leaves all service states waiting', () => {
  const status = createStartupSplashStatus(() => null, runtime);
  status.serviceCallbacks.onStartupStage('failed');
  assert.equal(status.getStatus().failureStep, '启动前检查');
  assert.ok(status.getStatus().services.every(({ state }) => state === 'waiting'));
});
