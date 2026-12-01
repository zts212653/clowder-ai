const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createInterfaceReloadHandler } = require('./interface-reload');

function fixture({ status = 'ready', responses = [], failFirst = false, statusCode = 200 } = {}) {
  const calls = [];
  const contents = new EventEmitter();
  const url = 'http://localhost:5613/thread/one#appearance';
  const window = { webContents: contents, isDestroyed: () => false };
  class MessageChannelMain {
    constructor() {
      this.port1 = Object.assign(new EventEmitter(), { start() {}, close() {} });
      this.port2 = this.port1;
    }
  }
  contents.getURL = () => url;
  contents.send = (channel) => calls.push(channel);
  contents.postMessage = (channel, _value, [port]) => {
    calls.push(channel);
    if (status !== null) queueMicrotask(() => port.emit('message', { data: status }));
  };
  let reloads = 0;
  contents.reloadIgnoringCache = () => {
    reloads += 1;
    calls.push('reload');
    queueMicrotask(() => {
      if (failFirst) {
        contents.getURL = () => 'about:blank';
        contents.emit('did-fail-load', {}, -102, 'refused', url, true);
      } else {
        contents.emit('did-navigate', {}, url, reloads === 1 ? statusCode : 200);
        contents.emit('did-finish-load');
      }
    });
  };
  contents.loadURL = async (target) => {
    calls.push(target);
    contents.emit('did-finish-load');
  };
  const dialog = {
    showMessageBox: async (...args) => {
      calls.push(args.at(-1));
      return { response: responses.shift() ?? 0 };
    },
  };
  return {
    run: createInterfaceReloadHandler({ dialog, MessageChannelMain, prepareTimeoutMs: 10, loadTimeoutMs: 100 }),
    window,
    calls,
    url,
  };
}

test('waits for preflight and reloads only the original contents without a dialog', async () => {
  const { run, window, calls } = fixture();
  await Promise.all([run(window), run(window)]);
  assert.deepEqual(calls, ['desktop-interface-reload:prepare', 'reload']);
});

test('a known attachment, failed draft save, or active editor keeps the page', async () => {
  for (const status of ['attachment', 'draft', 'busy']) {
    const { run, window, calls } = fixture({ status });
    await run(window);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].type, 'info');
  }
});

test('an open collaborative document stays mounted and has no reload action', async () => {
  const { run, window, calls } = fixture({ status: 'document' });
  await run(window);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].type, 'info');
  assert.match(calls[1].message, /协作文档/);
  assert.equal(calls[1].buttons, undefined);
});

test('an unsaved file editor draft keeps the page and says how to continue', async () => {
  const { run, window, calls } = fixture({ status: 'file' });
  await run(window);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].type, 'info');
  assert.match(calls[1].message, /保存或放弃/);
  assert.equal(calls[1].buttons, undefined);
});

test('no renderer answer keeps the original page unless the user explicitly continues', async () => {
  const stopped = fixture({ status: null });
  await stopped.run(stopped.window);
  assert.match(stopped.calls[1].message, /未保存/);
  assert.equal(stopped.calls[1].defaultId, 0);
  assert.equal(stopped.calls[1].cancelId, 0);
  assert.equal(stopped.calls.includes('reload'), false);

  const continued = fixture({ status: null, responses: [1] });
  await continued.run(continued.window);
  assert.equal(continued.calls.at(-1), 'reload');
});

test('uses native retry to navigate the same contents to the original URL after a load error', async () => {
  const { run, window, calls, url } = fixture({ failFirst: true, responses: [1] });
  await run(window);
  assert.equal(calls[1], 'reload');
  assert.equal(calls[2].type, 'error');
  assert.equal(calls[3], url);
});

test('gives native feedback when the main window is unavailable', async () => {
  const { run, calls } = fixture();
  await run(null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'info');
});

test('a loaded HTTP error still offers a retry instead of treating the error page as success', async () => {
  const { run, window, calls } = fixture({ statusCode: 503, responses: [1] });
  await run(window);
  assert.equal(calls[2].type, 'error');
  assert.equal(calls[3], 'reload');
});

test('tells the page to take input again whenever it gives up on the reload', async () => {
  const release = 'desktop-interface-reload:release';
  const kept = fixture({ status: null });
  await kept.run(kept.window);
  assert.equal(kept.calls.at(-1), release);

  const closed = fixture({ failFirst: true, responses: [0] });
  await closed.run(closed.window);
  assert.equal(closed.calls.at(-1), release);

  const reloaded = fixture();
  await reloaded.run(reloaded.window);
  assert.equal(reloaded.calls.includes(release), false);
});
