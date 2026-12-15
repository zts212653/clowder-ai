const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const net = require('node:net');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { unzipSync, strFromU8 } = require('fflate');
const { createWindowRecoveryController } = require('./window-recovery');
const { createStartupDiagnostics } = require('./startup-diagnostic-archive');
const { chooseRecoveryPorts, withRecoveryPorts } = require('./startup-port-recovery');
const { createNativeStartupRecovery, showStartupFailure } = require('./startup-state');
const { createShutdownController } = require('./shutdown-controller');
const { consumeSafeModeConsent, safeModeConsentPath } = require('./safe-mode-consent');

test('same verified installation can request a graceful restart once; a different install can only focus', async () => {
  const events = [];
  let answer;
  const window = { isDestroyed: () => false, isMinimized: () => false, show() {}, focus: () => events.push('focus') };
  const identity = { isOwn: true };
  const controller = createWindowRecoveryController({
    getState: () => ({ phase: 'ready', mainWindow: window }),
    getUserDataRoot: () => '/test',
    isShutdownRequest: (data) => data === identity,
    chooseSameInstance: () =>
      new Promise((resolve) => {
        events.push('choice');
        answer = resolve;
      }),
    restartOwned: () => events.push('coordinated-restart'),
    dbg() {},
  });
  await controller.handleSecondInstance([], {});
  const first = controller.handleSecondInstance([], identity);
  const repeat = controller.handleSecondInstance([], identity);
  assert.equal(events.filter((e) => e === 'choice').length, 1);
  answer('restart');
  await Promise.all([first, repeat]);
  assert.equal(events.filter((e) => e === 'coordinated-restart').length, 1);
});

test('only occupied endpoints move for one launch; unrelated listeners and durable storage stay in place', async () => {
  const initial = { instanceRoot: null, frontendPort: 38641, apiPort: 38642, redisPort: 38643 };
  const reservations = [38643, 45102];
  const result = await chooseRecoveryPorts(initial, ['apiPort'], async () => reservations.shift());
  assert.deepEqual(result, { apiPort: 45102 });
  const moved = withRecoveryPorts(initial, ['--clowder-recovery-ports=apiPort:45102']);
  assert.deepEqual(moved, {
    ...initial,
    apiPort: 45102,
    redirected: true,
    portRecoveryNotice: '本次启动已更换端口：API 38642 → 45102',
  });
  assert.equal(withRecoveryPorts(initial, []).apiPort, 38642);
  assert.throws(() => withRecoveryPorts(initial, ['--clowder-recovery-ports=apiPort:38643']));
  assert.throws(() => withRecoveryPorts(initial, ['--clowder-recovery-ports=apiPort:6399']));
  const { createStartupSplashStatus } = require('./startup-splash-status');
  assert.match(createStartupSplashStatus(() => null, moved).getStatus().notice, /38642 → 45102/);
  assert.throws(() =>
    withRecoveryPorts(initial, ['--clowder-recovery-ports=apiPort:45102', '--clowder-recovery-ports=apiPort:45103']),
  );
});

test('only a positively identified external service permits moving a durable Redis endpoint', async (t) => {
  const { probeRedisListener } = require('./redis-listener-ownership');
  // "probe-limited" is the deliberate replacement for the old bare "unknown": a listener
  // that never answers CONFIG GET dir has not proven anything about its owner, so it must
  // stay distinct from "external" and never enable automatic endpoint replacement.
  for (const [reply, expected] of [
    ['+PONG\r\n', 'probe-limited'],
    ['-NOAUTH Authentication required.\r\n', 'protected'],
    ['', 'probe-limited'],
    ['HTTP/1.1 400 Bad Request\r\n', 'other'],
  ]) {
    const listener = net.createServer((socket) => socket.once('data', () => socket.end(reply)));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    assert.equal(await probeRedisListener(listener.address().port, os.tmpdir(), async () => undefined), expected);
  }
});

test('a conflicting endpoint cannot offer either restart after an incomplete owned-service drain', async () => {
  const { createStartupFailureHandler } = require('./startup-failure-handler');
  let shown;
  const runtime = { frontendPort: 38641, apiPort: 38642, redisPort: 38643 };
  const recovery = createNativeStartupRecovery({
    app: {},
    runtime,
    userDataRoot: '/qa',
    shell: {},
    dialog: {
      showMessageBox: async (options) => {
        shown = options;
        return { response: options.cancelId };
      },
    },
  });
  const fail = createStartupFailureHandler({
    isQuitting: () => false,
    setPhase() {},
    dbg() {},
    reportStartup() {},
    sendSplashStatus() {},
    stopServices: async () => false,
    showFailure: recovery.showFailure,
    quitApp: async () => {},
  });
  await fail(Object.assign(new Error('conflict'), { code: 'DESKTOP_PORT_CONFLICT', conflictingPorts: ['apiPort'] }));
  assert.equal(
    shown.buttons.some((button) => button.includes('重启')),
    false,
  );
  assert.match(shown.detail, /未能确认原服务已退出/);
});

test('first verified external conflict relaunches automatically and the replacement cannot loop', async () => {
  const original = { frontendPort: 38641, apiPort: 38642, redisPort: 38643 };
  const prompts = [];
  let args;
  const native = (runtime) =>
    createNativeStartupRecovery({
      runtime,
      userDataRoot: '/qa',
      app: {
        relaunch: (opts) => {
          args = opts.args;
        },
        exit() {},
      },
      shell: {},
      dialog: {
        showMessageBox: async (opts) => {
          prompts.push(opts);
          return { response: opts.cancelId };
        },
      },
    });
  const error = Object.assign(new Error('Known external endpoint'), {
    code: 'DESKTOP_PORT_CONFLICT',
    conflictingPorts: ['apiPort'],
  });
  assert.equal(await native(original).showFailure('端口占用', error, true), 'relaunch');
  assert.equal(prompts.length, 0);
  const replacement = withRecoveryPorts(original, args);
  assert.equal(await native(replacement).showFailure('端口再次占用', error, true), 'quit');
  assert.equal(prompts.length, 1);
});

test('native ZIP keeps useful excerpts for all four processes and the actual API exception without carrying injected data', () => {
  const d = createStartupDiagnostics({ frontendPort: 38641, apiPort: 38642, redisPort: 38643 });
  const secret = 'PRIVATE_TEST_VALUE_123456';
  d.record('desktop', 'startup phase: services');
  d.record('redis', '123:M 30 Nov 2026 * Ready to accept connections tcp');
  d.record('web', '✓ Ready in 450ms');
  d.record(
    'api',
    'file:///C:/Users/' +
      secret +
      '/zod/v3/types.js:2476\nError: A discriminator value for key `kind` could not be extracted from all schema options',
  );
  for (const name of ['desktop', 'api', 'web', 'redis']) {
    d.record(
      name,
      'Authorization: Bearer ' +
        secret +
        '\n' +
        JSON.stringify({ msg: secret, threadId: secret, path: 'C:/Users/' + secret }),
    );
  }
  d.exit('api', 1, null);
  const summary = d.summary('api');
  assert.match(summary, /无法识别.*kind.*数据类型/);
  assert.match(summary, /38642/);
  assert.match(summary, /kind/);
  assert.match(summary, /1/);
  const files = unzipSync(d.archive());
  assert.deepEqual(Object.keys(files).sort(), ['api.log', 'desktop.log', 'redis.log', 'summary.json', 'web.log']);
  for (const bytes of Object.values(files))
    assert.doesNotMatch(strFromU8(bytes), /PRIVATE_TEST|C:\/Users\/|Bearer|threadId/);
  assert.match(strFromU8(files['redis.log']), /Ready to accept connections/);
  assert.match(strFromU8(files['web.log']), /450/);
  assert.match(strFromU8(files['desktop.log']), /services/);
  assert.match(strFromU8(files['api.log']), /discriminator/);
});

test('the actual native recovery choice leaves an unrelated loopback listener reachable and selects a free port', async (t) => {
  const external = net.createServer((socket) => socket.end('fixture'));
  external.listen(0, '127.0.0.1');
  await once(external, 'listening');
  t.after(() => new Promise((resolve) => external.close(resolve)));
  const original = {
    frontendPort: 38641,
    apiPort: external.address().port,
    redisPort: 38643,
    instanceRoot: '/fixture',
  };
  let argumentsForRelaunch;
  const recovery = createNativeStartupRecovery({
    runtime: original,
    userDataRoot: '/fixture',
    app: {
      relaunch: ({ args }) => {
        argumentsForRelaunch = args;
      },
      exit: () => {},
    },
    shell: {},
    dialog: { showMessageBox: async ({ buttons }) => ({ response: buttons.indexOf('自动选择空闲端口并重启') }) },
  });
  const error = Object.assign(new Error('conflict'), { code: 'DESKTOP_PORT_CONFLICT', conflictingPorts: ['apiPort'] });
  assert.equal(await recovery.showFailure('端口占用', error), 'relaunch');
  const moved = withRecoveryPorts(original, argumentsForRelaunch);
  assert.notEqual(moved.apiPort, original.apiPort);
  assert.equal(moved.frontendPort, original.frontendPort);
  assert.equal(moved.redisPort, original.redisPort);
  const replacement = net.createServer();
  replacement.listen(moved.apiPort, '127.0.0.1');
  await once(replacement, 'listening');
  await new Promise((resolve) => replacement.close(resolve));
  const old = net.connect(original.apiPort, '127.0.0.1');
  assert.equal(String((await once(old, 'data'))[0]), 'fixture');
  old.destroy();
});

test('the failed API retains its first stderr cause across chunks and exports a real ZIP without an operating API', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-diagnostic-'));
  const target = path.join(directory, 'diagnostic.zip');
  t.after(async () => {
    await fs.unlink(target);
    await fs.rmdir(directory);
  });
  const prompts = [];
  const recovery = createNativeStartupRecovery({
    runtime: { frontendPort: 38641, apiPort: 38642, redisPort: 38643 },
    userDataRoot: directory,
    app: {},
    shell: {},
    dialog: {
      showSaveDialog: async () => ({ filePath: target, canceled: false }),
      showMessageBox: async (opts) => {
        prompts.push(opts);
        return { response: prompts.length === 1 ? opts.buttons.indexOf('导出脱敏诊断 ZIP') : (opts.cancelId ?? 0) };
      },
    },
  });
  const child = new PassThrough();
  recovery.diagnostics.observeOutput('api', child);
  child.write('Error: A discriminator value for key `kind` could not be');
  child.end(' extracted from all schema options\nAuthorization: Bearer DO_NOT_EXPORT_THIS_VALUE');
  await once(child, 'end');
  recovery.diagnostics.exit('api', 1, null);
  recovery.diagnostics.record(
    'web',
    '[desktop-startup] {"phase":"prepare","state":"complete","durationMs":6357,"log":"DO_NOT_EXPORT_THIS_VALUE"}',
  );
  await recovery.showFailure('API stopped', Object.assign(new Error('API stopped'), { failedService: 'api' }));
  assert.match(prompts[0].detail, /38642.*退出状态 1.*无法识别.*kind.*数据类型/s);
  const files = unzipSync(await fs.readFile(target));
  assert.match(prompts[0].detail, /只需上传这一个 ZIP/);
  assert.equal(prompts[1].message, '脱敏诊断 ZIP 已保存');
  assert.match(prompts[1].detail, /只需上传这一个 ZIP/);
  assert.match(strFromU8(files['web.log']), /prepare complete 6357ms/);
  assert.match(strFromU8(files['api.log']), /discriminator/);
  for (const bytes of Object.values(files)) assert.doesNotMatch(strFromU8(bytes), /DO_NOT_EXPORT_THIS_VALUE/);
});

test('an alive API timeout produces a Chinese prompt, one safe retry and a redacted startup status', async () => {
  const { createStartupFailureHandler } = require('./startup-failure-handler');
  const { startupServiceError } = require('./startup-services');
  const runtime = { frontendPort: 38851, apiPort: 38852, redisPort: 38853 };
  for (const canDrain of [true, false]) {
    const events = [];
    let report;
    const recovery = createNativeStartupRecovery({
      runtime,
      userDataRoot: '/qa',
      app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
      shell: {},
      dialog: {
        showMessageBox: async (options) => {
          events.push('prompt');
          assert.equal(options.message, 'API 服务启动超时');
          assert.match(options.detail, /^API 未在 120 秒内通过就绪检查，超时时进程仍在运行（HTTP 端口 38852）。/);
          assert.doesNotMatch(options.detail, /端口已被占用|提前退出|did not start/);
          const retry = options.buttons.indexOf('重新启动桌面版');
          assert.equal(retry !== -1, canDrain);
          assert.equal(options.buttons[0], canDrain ? '重新启动桌面版' : '导出脱敏诊断 ZIP');
          assert.equal(options.buttons.at(-1), '退出');
          assert.equal(options.defaultId, 0);
          assert.equal(options.cancelId, options.buttons.length - 1);
          return { response: canDrain ? retry : options.cancelId };
        },
      },
    });
    const handle = createStartupFailureHandler({
      isQuitting: () => false,
      setPhase() {},
      dbg() {},
      reportStartup: (...args) => {
        report = args;
      },
      sendSplashStatus() {},
      stopServices: async () => {
        events.push('drain');
        recovery.diagnostics.exit('api', null, 'SIGTERM');
        return canDrain;
      },
      showFailure: recovery.showFailure,
      quitApp: async () => events.push('quit'),
    });
    const english = 'API did not start within 120s (HTTP port 38852)';
    await handle(startupServiceError('API', english, { state: 'timed-out', port: 38852, waitMs: 120_000 }));
    assert.equal(report[1], english);
    assert.equal(report[2].startupReadiness.service, 'api');
    assert.deepEqual(events, canDrain ? ['drain', 'prompt', 'relaunch', 'exit'] : ['drain', 'prompt', 'quit']);
    const files = unzipSync(recovery.diagnostics.archive());
    const summary = JSON.parse(strFromU8(files['summary.json']));
    assert.deepEqual(summary.readiness, { service: 'api', state: 'timed-out', port: 38852, waitMs: 120_000 });
    assert.match(strFromU8(files['api.log']), /API did not start within 120s \(HTTP port 38852\)/);
  }
});

test('a generic retry flag keeps the pre-existing restart path distinct from typed readiness', async () => {
  const prompts = [];
  const events = [];
  const recovery = createNativeStartupRecovery({
    runtime: { frontendPort: 38851, apiPort: 38852, redisPort: 38853 },
    userDataRoot: '/qa',
    app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
    shell: {},
    dialog: {
      showMessageBox: async (options) => {
        prompts.push(options);
        return { response: options.buttons.indexOf('重新启动') };
      },
    },
  });
  const error = Object.assign(new Error('Redis failed'), { failedService: 'redis' });
  assert.equal(await recovery.showFailure('Redis failed', error, true, true), 'relaunch');
  assert.deepEqual(prompts[0].buttons, [
    '重新启动',
    '保留旧数据，以全新数据空间启动（可稍后由 AI 迁移）',
    '导出脱敏诊断 ZIP',
    '打开日志目录',
    '退出',
  ]);
  assert.equal(prompts[0].defaultId, 0);
  assert.equal(prompts[0].cancelId, 4);
  assert.match(prompts[0].detail, /启动诊断：Redis failed/);
  assert.deepEqual(events, ['relaunch', 'exit']);

  prompts.length = 0;
  events.length = 0;
  await recovery.showFailure('Redis failed', error, true, false);
  assert.deepEqual(prompts[0].buttons, [
    '保留旧数据，以全新数据空间启动（可稍后由 AI 迁移）',
    '导出脱敏诊断 ZIP',
    '打开日志目录',
    '退出',
  ]);
  assert.equal(prompts[0].defaultId, 1, 'with no retry the diagnostic export stays the default, not the new epoch');
  assert.equal(prompts[0].cancelId, 3);
  assert.deepEqual(events, []);
});

test('opening the log folder is auxiliary and returns to the failure dialog', async () => {
  const prompts = [];
  let opened = 0;
  const recovery = createNativeStartupRecovery({
    runtime: { frontendPort: 38851, apiPort: 38852, redisPort: 38853 },
    userDataRoot: '/qa',
    app: {
      relaunch: () => assert.fail('log folder must not relaunch'),
      exit: () => assert.fail('log folder must not exit'),
    },
    shell: {
      openPath: async (target) => {
        opened++;
        assert.match(target, /data[\\/]logs/);
      },
    },
    dialog: {
      showMessageBox: async (options) => {
        prompts.push(options);
        return { response: prompts.length === 1 ? options.buttons.indexOf('打开日志目录') : options.cancelId };
      },
    },
  });
  const error = Object.assign(new Error('Redis failed'), { failedService: 'redis' });
  assert.equal(await recovery.showFailure('Redis failed', error, true, false), 'quit');
  assert.equal(opened, 1);
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1].buttons, prompts[0].buttons);
});

test('coordinated restart waits for confirmed owned-process exit and never relaunches after a failed drain', async () => {
  for (const stopped of [true, false]) {
    const actions = [];
    let finish;
    const manager = {
      stopAll: ({ verifyExit }) => {
        assert.equal(verifyExit, true);
        actions.push('stop');
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    };
    const controller = createShutdownController({
      app: { relaunch: () => actions.push('relaunch'), quit: () => actions.push('quit') },
      startupController: new AbortController(),
      getServices: () => manager,
      setServices: () => {},
      getTray: () => null,
      setTray: () => {},
      getUpdater: () => null,
      getUpdatePrompt: () => null,
      setUpdatePrompt: () => {},
      setQuitting: () => {},
      setPhase: () => {},
      dbg: () => {},
      onRestartRefused: () => actions.push('refused'),
    });
    const completion = controller.quitApp({ restart: true });
    assert.deepEqual(actions, ['stop']);
    finish(stopped);
    await completion;
    assert.deepEqual(actions, stopped ? ['stop', 'relaunch', 'quit'] : ['stop', 'refused']);
  }
});

const SAFE_MODE_LABEL = '以安全模式启动（仅本次，保留数据）';
const FRESH_EPOCH_LABEL = '保留旧数据，以全新数据空间启动（可稍后由 AI 迁移）';

test('API startup failure offers a one-launch safe-mode relaunch that writes only the consent marker', async () => {
  for (const readiness of [
    { state: 'timed-out', port: 38852, waitMs: 120_000 },
    { state: 'exited', exit: 1, port: 38852 },
  ]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-safe-mode-'));
    const events = [];
    let supplied;
    try {
      const error = Object.assign(new Error('API did not start'), {
        failedService: 'api',
        startupReadiness: { service: 'api', ...readiness },
      });
      const outcome = await showStartupFailure({
        app: { relaunch: () => events.push('relaunch'), exit: (code) => events.push(`exit:${code}`) },
        dialog: {
          showMessageBox: async (options) => {
            supplied = options;
            return { response: options.buttons.indexOf(SAFE_MODE_LABEL) };
          },
        },
        shell: { openPath: async () => {} },
        message: 'API did not start',
        userDataRoot: root,
        exportDiagnostics: async () => {},
        error,
      });
      assert.equal(outcome, 'relaunch');
      assert.deepEqual(events, ['relaunch', 'exit:0']);
      assert.deepEqual(supplied.buttons, [
        '重新启动桌面版',
        SAFE_MODE_LABEL,
        FRESH_EPOCH_LABEL,
        '导出脱敏诊断 ZIP',
        '打开日志目录',
        '退出',
      ]);
      assert.equal(supplied.defaultId, 0, 'the ordinary recovery action stays the default');
      assert.equal(supplied.cancelId, supplied.buttons.length - 1);
      assert.match(supplied.detail, /安全模式仅本次生效/);
      assert.match(supplied.detail, /不改动、不删除历史数据/);
      assert.match(supplied.detail, /跳过插件与启动恢复/);
      assert.equal(fsSync.existsSync(safeModeConsentPath(root)), true, 'the chosen recovery records one relaunch');
      assert.equal(consumeSafeModeConsent(root), true);
      assert.equal(consumeSafeModeConsent(root), false, 'the next ordinary launch is not safe mode');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test('API identity from failedService or an explicit API code still offers safe mode', async () => {
  for (const error of [
    Object.assign(new Error('API stopped'), { failedService: 'api' }),
    Object.assign(new Error('API boot failed'), { code: 'API_STARTUP_FAILED' }),
  ]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-safe-mode-identity-'));
    const events = [];
    let supplied;
    try {
      const outcome = await showStartupFailure({
        app: { relaunch: () => events.push('relaunch'), exit: (code) => events.push(`exit:${code}`) },
        dialog: {
          showMessageBox: async (options) => {
            supplied = options;
            return { response: options.buttons.indexOf(SAFE_MODE_LABEL) };
          },
        },
        shell: { openPath: async () => {} },
        message: 'API stopped',
        userDataRoot: root,
        error,
      });
      assert.equal(outcome, 'relaunch');
      assert.deepEqual(events, ['relaunch', 'exit:0']);
      assert.deepEqual(supplied.buttons, [SAFE_MODE_LABEL, FRESH_EPOCH_LABEL, '打开日志目录', '退出']);
      assert.equal(supplied.defaultId, supplied.buttons.length - 1, 'recovery choices are never the default');
      assert.equal(supplied.cancelId, 3);
      assert.equal(fsSync.existsSync(safeModeConsentPath(root)), true);
      assert.equal(consumeSafeModeConsent(root), true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test('safe mode already active never offers the safe-mode button again', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-safe-mode-active-'));
  const events = [];
  let active = true;
  let supplied;
  try {
    const recovery = createNativeStartupRecovery({
      runtime: { frontendPort: 38851, apiPort: 38852, redisPort: 38853 },
      userDataRoot: root,
      app: { relaunch: () => events.push('relaunch'), exit: () => events.push('exit') },
      shell: {},
      safeMode: () => active,
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: options.cancelId };
        },
      },
    });
    const error = Object.assign(new Error('API did not start'), {
      failedService: 'api',
      startupReadiness: { service: 'api', state: 'timed-out', port: 38852, waitMs: 120_000 },
    });
    assert.equal(await recovery.showFailure('API did not start', error, true), 'quit');
    assert.deepEqual(supplied.buttons, [
      '重新启动桌面版',
      FRESH_EPOCH_LABEL,
      '导出脱敏诊断 ZIP',
      '打开日志目录',
      '退出',
    ]);
    assert.equal(supplied.buttons.includes(SAFE_MODE_LABEL), false);
    assert.equal(supplied.buttons.includes(FRESH_EPOCH_LABEL), true);
    assert.doesNotMatch(supplied.detail, /安全模式仅本次生效/);
    assert.equal(fsSync.existsSync(safeModeConsentPath(root)), false);
    assert.deepEqual(events, []);

    active = false;
    await recovery.showFailure('API did not start', error, true);
    assert.ok(supplied.buttons.includes(SAFE_MODE_LABEL), 'a getter lets the launch consume safe mode before showing');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('port conflicts and non-API failures never offer safe mode', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-safe-mode-excluded-'));
  try {
    const app = { relaunch: () => {}, exit: () => {} };
    const show = async (error) => {
      let supplied;
      const outcome = await showStartupFailure({
        app,
        dialog: {
          showMessageBox: async (options) => {
            supplied = options;
            return { response: options.buttons.indexOf(SAFE_MODE_LABEL) };
          },
        },
        shell: { openPath: async () => {} },
        message: 'startup failed',
        userDataRoot: root,
        error,
      });
      return { supplied, outcome };
    };

    const conflict = await show(
      Object.assign(new Error('port occupied'), {
        code: 'DESKTOP_PORT_CONFLICT',
        conflictingPorts: ['apiPort'],
        failedService: 'api',
        startupReadiness: { service: 'api', state: 'exited', exit: 1, port: 38852 },
      }),
    );
    assert.deepEqual(conflict.supplied.buttons, ['已关闭占用方，重启桌面版', '打开日志目录', '退出桌面版，保留原服务']);
    assert.equal(conflict.supplied.buttons.includes(SAFE_MODE_LABEL), false);
    assert.equal(conflict.supplied.buttons.includes(FRESH_EPOCH_LABEL), false);
    assert.doesNotMatch(conflict.supplied.detail, /安全模式仅本次生效/);
    assert.equal(conflict.outcome, 'quit');
    assert.equal(fsSync.existsSync(safeModeConsentPath(root)), false);

    const redis = await show(
      Object.assign(new Error('Redis failed'), { failedService: 'redis', recovery: { allowMemoryOnce: true } }),
    );
    assert.equal(redis.supplied.buttons.includes(SAFE_MODE_LABEL), false);
    assert.deepEqual(redis.supplied.buttons, [
      '仅本次使用内存存储并重启',
      FRESH_EPOCH_LABEL,
      '打开日志目录',
      '退出',
    ]);

    const web = await show(
      Object.assign(new Error('Web failed'), {
        failedService: 'web',
        startupReadiness: { service: 'web', state: 'exited', exit: 1, port: 38851 },
      }),
    );
    assert.equal(web.supplied.buttons.includes(SAFE_MODE_LABEL), false);
    assert.deepEqual(web.supplied.buttons, ['重新启动桌面版', FRESH_EPOCH_LABEL, '打开日志目录', '退出']);
    assert.equal(fsSync.existsSync(safeModeConsentPath(root)), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a safe-mode failure without a usable relaunch target does not offer the button', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-safe-mode-no-app-'));
  try {
    let supplied;
    const error = Object.assign(new Error('API did not start'), {
      failedService: 'api',
      startupReadiness: { service: 'api', state: 'exited', exit: 1, port: 38852 },
    });
    const outcome = await showStartupFailure({
      app: {},
      dialog: {
        showMessageBox: async (options) => {
          supplied = options;
          return { response: options.cancelId };
        },
      },
      shell: { openPath: async () => {} },
      message: 'API did not start',
      userDataRoot: root,
      error,
    });
    assert.equal(outcome, 'quit');
    assert.deepEqual(supplied.buttons, ['重新启动桌面版', '打开日志目录', '退出']);
    assert.equal(supplied.buttons.includes(SAFE_MODE_LABEL), false);
    assert.equal(supplied.buttons.includes(FRESH_EPOCH_LABEL), false);
    assert.equal(fsSync.existsSync(safeModeConsentPath(root)), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
