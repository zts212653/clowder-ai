const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createStartupReporter, showStartupFailure } = require('./startup-state');
const { createStartupFailureHandler } = require('./startup-failure-handler');
const { consentPath, consumeMemoryFallbackConsent } = require('./memory-fallback-consent');
const { freshRequestPath, pointerPath, resolveActiveEpochRoot } = require('./storage-epoch');

const freshEpochLabel = '保留旧数据，以全新数据空间启动（可稍后由 AI 迁移）';

test('a supervisor can read terminal failure before any UI action, without stale process identity', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-state-'));
  try {
    const report = createStartupReporter(root);
    report('starting');
    report('failed', 'API exited before ready');
    const state = JSON.parse(fs.readFileSync(path.join(root, 'startup-state.json')));
    assert.equal(state.phase, 'failed');
    assert.equal(state.pid, process.pid);
    assert.equal(state.message, 'API exited before ready');
    assert.ok(state.updatedAt >= state.startedAt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup failure handler reports the sanitized failure before showing it and stopping services', async () => {
  const events = [];
  let phase;
  let shownMessage;
  const handler = createStartupFailureHandler({
    isQuitting: () => false,
    setPhase: (value) => {
      phase = value;
    },
    dbg: () => {},
    reportStartup: (value, message) => events.push(`report:${value}:${message}`),
    sendSplashStatus: (message) => events.push(`splash:${message}`),
    stopServices: async () => events.push('stop'),
    showFailure: async (message) => {
      shownMessage = message;
      events.push('show');
    },
    quitApp: async () => events.push('quit'),
  });

  await handler(new Error('connect ECONNREFUSED https://secret.example/token\nretry'));

  assert.equal(phase, 'failed');
  assert.equal(shownMessage, 'connect ECONNREFUSED [url] retry', 'the dialog gets the safe message, not the raw error');
  assert.deepEqual(events, [
    'report:failed:connect ECONNREFUSED [url] retry',
    'splash:Startup failed: 请查看启动错误与日志',
    'stop',
    'show',
    'quit',
  ]);
  assert.ok(events.indexOf('show') > events.indexOf('stop'), 'services stop before the dialog opens');
});

test('startup failure handler stops services once through a shared promise and honours an in-progress quit', async () => {
  const events = [];
  let isQuitting = false;
  let resolveStop;
  const handler = createStartupFailureHandler({
    isQuitting: () => isQuitting,
    setPhase: () => {},
    dbg: () => {},
    reportStartup: () => {},
    sendSplashStatus: () => {},
    stopServices: () => {
      events.push('stop');
      return new Promise((resolve) => {
        resolveStop = resolve;
      });
    },
    showFailure: async () => events.push('show'),
    quitApp: async () => {
      events.push('quit');
      isQuitting = true;
    },
  });

  const first = handler(new Error('first failure'));
  const second = handler(new Error('second failure'));
  assert.equal(first, second, 'concurrent failures share one shutdown promise');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['stop'], 'the failure dialog waits for the services to stop');
  resolveStop();
  await first;
  assert.deepEqual(events, ['stop', 'show', 'quit']);

  await handler(new Error('a later failure'));
  assert.deepEqual(events, ['stop', 'show', 'quit'], 'a failure after quit begins cannot rerun the shutdown');
});

test('startup failure handler awaits failing cleanup and still shows the dialog and quits', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const events = [];
    const logged = [];
    const handler = createStartupFailureHandler({
      isQuitting: () => false,
      setPhase: () => {},
      dbg: (line) => logged.push(line),
      reportStartup: () => {},
      sendSplashStatus: () => {},
      stopServices: async () => {
        throw new Error('stop failed');
      },
      showFailure: async () => {
        throw new Error('dialog failed');
      },
      quitApp: async () => events.push('quit'),
    });

    await handler(new Error('startup failed'));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(unhandled, [], 'the rejected cleanup promises are awaited, not orphaned');
    assert.deepEqual(events, ['quit'], 'a cleanup failure still reaches the final quit');
    assert.ok(logged.includes('Desktop startup failure: could not stop services: stop failed'));
    assert.ok(logged.includes('Desktop startup failure: could not show the failure dialog: dialog failed'));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('the asynchronous startup prompt opens the actual logs directory only when selected', async () => {
  const opened = [];
  let supplied;
  let calls = 0;
  await showStartupFailure({
    dialog: {
      showMessageBox: async (options) => {
        supplied = options;
        return { response: calls++ === 0 ? options.buttons.indexOf('打开日志目录') : options.cancelId };
      },
    },
    shell: { openPath: async (dir) => opened.push(dir) },
    message: 'API exited',
    logDir: 'private/logs',
  });
  assert.match(supplied.detail, /API exited.*\n\n.*private\/logs/);
  assert.deepEqual(opened, ['private/logs']);
});

test('the startup prompt offers one-launch memory storage only for a recoverable Redis failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-memory-offer-'));
  const events = [];
  let supplied;
  const app = {
    relaunch: () => events.push('relaunch'),
    exit: (code) => events.push(`exit:${code}`),
  };
  try {
    const outcome = await showStartupFailure({
      app,
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: 0 };
        },
      },
      shell: { openPath: async () => {} },
      message: 'Redis 不可用',
      userDataRoot: root,
      error: Object.assign(new Error('Redis 不可用'), {
        code: 'REDIS_UNAVAILABLE',
        recovery: { allowMemoryOnce: true },
      }),
    });
    assert.deepEqual(supplied.buttons, ['仅本次使用内存存储并重启', freshEpochLabel, '打开日志目录', '退出']);
    assert.equal(supplied.defaultId, 0, 'the memory choice stays the default recovery action');
    assert.equal(supplied.cancelId, 3, 'quit stays the cancel action');
    assert.deepEqual(events, ['relaunch', 'exit:0']);
    assert.equal(outcome, 'relaunch');
    assert.equal(fs.existsSync(consentPath(root)), true, 'the chosen degraded launch is recorded for the relaunch');
    assert.equal(
      fs.existsSync(freshRequestPath(root)),
      false,
      'the fresh-epoch marker is not set by the memory choice',
    );
    assert.equal(consumeMemoryFallbackConsent(root), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const response of [0, 2]) {
  test(`a port conflict lets the user ${response === 0 ? 'relaunch after freeing the port' : 'quit and keep the listener'}`, async () => {
    const events = [];
    const outcome = await showStartupFailure({
      app: { relaunch: () => events.push('relaunch'), exit: (code) => events.push(`exit:${code}`) },
      dialog: {
        showMessageBox: async ({ buttons, defaultId, cancelId, detail }) => {
          assert.deepEqual(buttons, ['已关闭占用方，重启桌面版', '打开日志目录', '退出桌面版，保留原服务']);
          assert.equal(defaultId, 2);
          assert.equal(cancelId, 2);
          assert.match(detail, /先确认占用方并正常退出/);
          return { response };
        },
      },
      message: 'Web port ownership could not be confirmed',
      logDir: 'private/logs',
      error: { code: 'DESKTOP_PORT_CONFLICT' },
    });
    assert.equal(outcome, response === 0 ? 'relaunch' : 'quit');
    assert.deepEqual(events, response === 0 ? ['relaunch', 'exit:0'] : []);
  });
}

test('an unrecoverable startup failure keeps the plain dialog and never consents to memory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-memory-denied-'));
  let supplied;
  const events = [];
  try {
    const outcome = await showStartupFailure({
      app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: options.cancelId };
        },
      },
      shell: { openPath: async () => {} },
      message: 'API exited',
      userDataRoot: root,
      error: new Error('API exited'),
    });
    assert.deepEqual(supplied.buttons, [freshEpochLabel, '打开日志目录', '退出']);
    assert.equal(supplied.defaultId, supplied.cancelId, 'without recovery or export the safe default is quit');
    assert.equal(supplied.cancelId, 2);
    assert.equal(fs.existsSync(consentPath(root)), false);
    assert.equal(fs.existsSync(freshRequestPath(root)), false);
    assert.equal(fs.existsSync(pointerPath(root)), false);
    assert.equal(outcome, 'quit');
    assert.deepEqual(events, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a Redis failure that cannot degrade (isolated) is not offered the memory choice', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-memory-isolated-'));
  let supplied;
  const events = [];
  try {
    const outcome = await showStartupFailure({
      app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: options.cancelId };
        },
      },
      shell: { openPath: async () => {} },
      message: 'Redis 不可用',
      userDataRoot: root,
      error: Object.assign(new Error('Redis 不可用'), {
        code: 'REDIS_UNAVAILABLE',
        recovery: { allowMemoryOnce: false },
      }),
    });
    assert.deepEqual(supplied.buttons, [freshEpochLabel, '打开日志目录', '退出']);
    assert.equal(
      supplied.buttons.some((label) => label.includes('内存')),
      false,
      'the isolated instance can never honor the memory choice',
    );
    assert.doesNotMatch(supplied.detail, /临时内存存储/);
    assert.match(supplied.detail, /不会删除或改名任何旧文件/);
    assert.equal(fs.existsSync(consentPath(root)), false);
    assert.equal(fs.existsSync(freshRequestPath(root)), false);
    assert.equal(outcome, 'quit');
    assert.deepEqual(events, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a generic startup failure can request a fresh epoch while leaving the old root in place', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-fresh-epoch-'));
  const legacyFile = path.join(root, 'data', 'redis', 'appendonly.aof');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, 'legacy-aof');
  const events = [];
  let supplied;
  try {
    const outcome = await showStartupFailure({
      app: { relaunch: () => events.push('relaunch'), exit: (code) => events.push(`exit:${code}`) },
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: options.buttons.indexOf(freshEpochLabel) };
        },
      },
      shell: { openPath: async () => {} },
      message: 'API exited',
      userDataRoot: root,
      error: new Error('API exited'),
    });
    assert.equal(outcome, 'relaunch');
    assert.deepEqual(events, ['relaunch', 'exit:0']);
    assert.deepEqual(supplied.buttons, [freshEpochLabel, '打开日志目录', '退出']);
    assert.match(supplied.detail, /不会删除或改名任何旧文件/);
    const request = JSON.parse(fs.readFileSync(freshRequestPath(root), 'utf8'));
    assert.equal(request.scope, 'single-launch');
    assert.equal(request.baseEpoch, 1);
    assert.equal(fs.existsSync(pointerPath(root)), false, 'the dialog only writes the one-shot marker');
    assert.equal(fs.existsSync(path.join(root, 'epochs')), false, 'no directory is moved before relaunch');
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), 'legacy-aof');

    // The relaunched startup consumes the request: the old root stays as a read-only
    // legacy source while the new slot becomes active.
    const next = resolveActiveEpochRoot(root, { env: {} });
    assert.equal(next.activeEpoch, 2);
    assert.equal(next.activeRoot, path.join(root, 'epochs', 'v2'));
    assert.equal(next.legacySources[0].root, root);
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), 'legacy-aof');
    assert.equal(fs.existsSync(freshRequestPath(root)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the fresh-epoch escape hatch is hidden for port conflicts and when relaunch is unsafe', async () => {
  for (const scenario of [
    {
      name: 'port conflict',
      error: Object.assign(new Error('occupied'), {
        code: 'DESKTOP_PORT_CONFLICT',
        conflictingPorts: ['apiPort'],
      }),
      canRestart: true,
      withApp: true,
      withRoot: true,
    },
    {
      name: 'conflictingPorts without code',
      error: Object.assign(new Error('occupied'), { conflictingPorts: ['apiPort'] }),
      canRestart: true,
      withApp: true,
      withRoot: true,
    },
    {
      name: 'canRestart=false',
      error: Object.assign(new Error('redis failed'), { failedService: 'redis' }),
      canRestart: false,
      withApp: true,
      withRoot: true,
    },
    {
      name: 'no app',
      error: new Error('redis failed'),
      canRestart: true,
      withApp: false,
      withRoot: true,
    },
    {
      name: 'no userDataRoot',
      error: new Error('redis failed'),
      canRestart: true,
      withApp: true,
      withRoot: false,
    },
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-fresh-hidden-'));
    let supplied;
    try {
      const events = [];
      await showStartupFailure({
        ...(scenario.withApp
          ? { app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') } }
          : {}),
        dialog: {
          showMessageBox: async (options) => {
            supplied = options;
            return { response: options.cancelId };
          },
        },
        shell: { openPath: async () => {} },
        logDir: 'private/logs',
        message: scenario.error.message,
        ...(scenario.withRoot ? { userDataRoot: root } : {}),
        error: scenario.error,
        canRestart: scenario.canRestart,
      });
      assert.equal(
        supplied.buttons.some((label) => label.includes('保留旧数据')),
        false,
        `${scenario.name} must not offer the fresh-epoch escape hatch`,
      );
      assert.equal(
        supplied.buttons.some((label) => label.includes('全新数据空间')),
        false,
      );
      assert.equal(fs.existsSync(freshRequestPath(root)), false, `${scenario.name} must not write a request marker`);
      assert.deepEqual(events, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a failed fresh-epoch marker write warns and quits without relaunching', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-fresh-write-fail-'));
  const notADirectory = path.join(base, 'not-a-directory');
  fs.writeFileSync(notADirectory, 'file');
  const prompts = [];
  const events = [];
  try {
    const outcome = await showStartupFailure({
      app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
      dialog: {
        showMessageBox: async (options) => {
          prompts.push(options);
          if (prompts.length === 1) return { response: options.buttons.indexOf(freshEpochLabel) };
          return { response: 0 };
        },
      },
      shell: { openPath: async () => {} },
      message: 'API exited',
      userDataRoot: notADirectory,
      error: new Error('API exited'),
    });
    assert.equal(outcome, 'quit');
    assert.deepEqual(events, [], 'a failed marker write must not relaunch into the same failure');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].message, '无法创建全新数据空间');
    assert.match(prompts[1].detail, /旧数据未做任何改动/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a relaunching failure dialog does not also quit the app', async () => {
  const events = [];
  const handler = createStartupFailureHandler({
    isQuitting: () => false,
    setPhase: () => {},
    dbg: () => {},
    reportStartup: () => {},
    sendSplashStatus: () => {},
    stopServices: async () => events.push('stop'),
    showFailure: async () => 'relaunch',
    quitApp: async () => events.push('quit'),
  });
  await handler(new Error('Redis 不可用'));
  assert.deepEqual(events, ['stop'], 'the relaunched process owns the next attempt');
});

test('the startup reporter records safeMode on every state and defaults it to false', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-state-safe-mode-'));
  try {
    const plainDir = path.join(root, 'plain');
    const plain = createStartupReporter(plainDir);
    plain('starting');
    const plainState = JSON.parse(fs.readFileSync(path.join(plainDir, 'startup-state.json')));
    assert.equal(plainState.phase, 'starting');
    assert.equal(plainState.safeMode, false, 'an ordinary launch is explicitly not safe mode');

    let active = true;
    const safeDir = path.join(root, 'safe');
    const report = createStartupReporter(safeDir, { safeMode: () => active });
    report('starting');
    assert.equal(JSON.parse(fs.readFileSync(path.join(safeDir, 'startup-state.json'))).safeMode, true);
    report('ready');
    const readyState = JSON.parse(fs.readFileSync(path.join(safeDir, 'startup-state.json')));
    assert.equal(readyState.phase, 'ready');
    assert.equal(readyState.safeMode, true);

    active = false;
    report('failed', 'later ordinary launch');
    const failedState = JSON.parse(fs.readFileSync(path.join(safeDir, 'startup-state.json')));
    assert.equal(failedState.phase, 'failed');
    assert.equal(failedState.safeMode, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
