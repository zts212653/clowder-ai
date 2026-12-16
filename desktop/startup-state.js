const fs = require('node:fs');
const path = require('node:path');
const { requestMemoryFallbackOnce } = require('./memory-fallback-consent');
const { requestSafeModeOnce } = require('./safe-mode-consent');
const { requestFreshEpochOnce } = require('./storage-epoch');
const uploadHint = '反馈时只需上传这一个 ZIP，无需另外发送日志或截图。';
const freshEpochLabel = '保留旧数据，以全新数据空间启动（可稍后由 AI 迁移）';

function resolveSafeModeOption(value) {
  if (typeof value === 'function') {
    try {
      return value() === true;
    } catch {
      return false;
    }
  }
  return value === true;
}

// Safe mode is a recovery for an API that could not start on its own. Port
// conflicts must keep their own recovery path, and non-API failures say
// nothing about the API, so neither may offer this choice.
function isApiStartupFailure(error) {
  if (!error || error.code === 'DESKTOP_PORT_CONFLICT') return false;
  if (error.failedService === 'api' || error.startupReadiness?.service === 'api') return true;
  return (
    typeof error.code === 'string' &&
    /^(?:DESKTOP_)?API_(?:BOOT|START|STARTUP|READINESS|READY|SPAWN|EXIT)/i.test(error.code)
  );
}

function httpReadinessCopy({ service, state, port, waitMs, exit }) {
  const label = service === 'api' ? 'API' : 'Web';
  if (state === 'timed-out') {
    return {
      title: `${label} 服务启动超时`,
      detail: `${label} 未在 ${waitMs / 1000} 秒内通过就绪检查，超时时进程仍在运行（HTTP 端口 ${port}）。`,
    };
  }
  if (state === 'spawn-failed') {
    return { title: `${label} 服务未能启动`, detail: `未能启动 ${label} 进程（HTTP 端口 ${port}）。` };
  }
  if (exit === 'stopping') {
    return {
      title: `${label} 服务进程正在停止`,
      detail: `${label} 进程在启动完成前开始停止（HTTP 端口 ${port}）。`,
    };
  }
  const status = Number.isInteger(exit) ? `退出码 ${exit}` : `退出信号 ${exit}`;
  return {
    title: `${label} 服务进程已退出`,
    detail: `${label} 进程在桌面启动完成前退出（HTTP 端口 ${port}，${status}）。`,
  };
}

/** Written before UI prompts so supervisors can observe failure without inspecting native dialogs. */
function createStartupReporter(logDir, options = {}) {
  const startedAt = Date.now();
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, 'startup-state.json');
  return (phase, message, diagnostics) => {
    const state = {
      version: 1,
      pid: process.pid,
      phase,
      safeMode: resolveSafeModeOption(options.safeMode),
      startedAt,
      updatedAt: Date.now(),
      elapsedMs: Date.now() - startedAt,
      ...(message ? { message } : {}),
      ...(diagnostics ? { diagnostics } : {}),
    };
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2));
    fs.renameSync(temp, file);
    return state;
  };
}
async function showStartupFailure({
  app,
  dialog,
  shell,
  message,
  logDir,
  error,
  userDataRoot,
  recoverPorts,
  exportDiagnostics,
  summary,
  canRestart = true,
  // f37's production branch already offers a generic restart for other startup
  // failures. Keep that capability available when this file is merged there;
  // typed readiness errors still take the specific label and copy below.
  allowRetry = false,
  safeMode = false,
}) {
  const resolvedLogDir = logDir ?? path.join(userDataRoot, 'data', 'logs');
  // Memory storage is a degraded mode, so it is offered only when the failure
  // itself says consent is possible, and the choice applies to a single launch.
  const canUseMemory = Boolean(canRestart && error?.recovery?.allowMemoryOnce && app && userDataRoot);
  const portConflict = Boolean(canRestart && app && error?.code === 'DESKTOP_PORT_CONFLICT');
  const safeModeActive = resolveSafeModeOption(safeMode);
  const canOfferSafeMode = Boolean(
    canRestart === true &&
      !safeModeActive &&
      !portConflict &&
      app &&
      typeof app.relaunch === 'function' &&
      typeof app.exit === 'function' &&
      userDataRoot &&
      isApiStartupFailure(error),
  );
  const readiness = error?.startupReadiness && httpReadinessCopy(error.startupReadiness);
  const canRetry = Boolean(canRestart && app && (readiness || allowRetry));
  // Escape hatch for a non-port failure: keep every old byte untouched and switch
  // the next launch to a fresh epoch slot. Port conflicts are excluded (they belong
  // to the port-recovery flow) and the choice is never offered when a relaunch is
  // not safe (canRestart === false).
  const canStartFreshEpoch = Boolean(
    canRestart &&
      app &&
      typeof app.relaunch === 'function' &&
      typeof app.exit === 'function' &&
      userDataRoot &&
      !portConflict &&
      error?.code !== 'DESKTOP_PORT_CONFLICT' &&
      !error?.conflictingPorts?.length,
  );
  // Put recovery/export first: opening the log folder is a diagnostic fallback,
  // not the ordinary user's default or Enter target. Quit stays the cancel
  // action so Esc and window close keep their existing meaning.
  const actions = [];
  const addAction = (label, action) => {
    actions.push({ label, action });
    return actions.length - 1;
  };
  let portChoice = -1;
  let memoryChoice = -1;
  let retryChoice = -1;
  let safeModeChoice = -1;
  let freshEpochChoice = -1;
  let closedChoice = -1;
  if (portConflict) {
    if (canRestart && error?.conflictingPorts?.length && recoverPorts) {
      portChoice = addAction('自动选择空闲端口并重启', 'port');
    }
  } else if (canUseMemory) {
    memoryChoice = addAction('仅本次使用内存存储并重启', 'memory');
  } else if (canRetry) {
    retryChoice = addAction(readiness ? '重新启动桌面版' : '重新启动', 'retry');
  }
  if (canOfferSafeMode) {
    safeModeChoice = addAction('以安全模式启动（仅本次，保留数据）', 'safe-mode');
  }
  if (canStartFreshEpoch) freshEpochChoice = addAction(freshEpochLabel, 'fresh-epoch');
  const exportIndex = exportDiagnostics ? addAction('导出脱敏诊断 ZIP', 'export') : -1;
  if (portConflict && canRestart) closedChoice = addAction('已关闭占用方，重启桌面版', 'closed');
  const logIndex = addAction('打开日志目录', 'logs');
  const quitIndex = addAction(portConflict ? '退出桌面版，保留原服务' : '退出', 'quit');
  const buttons = actions.map(({ label }) => label);
  // Safe mode and fresh-epoch are explicit recovery choices, never the default.
  const defaultId =
    [portChoice, memoryChoice, retryChoice, exportIndex].find((index) => index !== -1) ?? quitIndex;
  const detail = [
    readiness?.detail || '桌面版未能完成启动。请查看下方信息或导出诊断。',
    ...(summary ? [summary] : []),
    ...(!readiness && message ? [`启动诊断：${message}`] : []),
    ...(portConflict
      ? [
          portChoice === -1
            ? '如需使用原端口，请先确认占用方并正常退出。'
            : '可以为本次启动自动选择空闲端口，也可以正常退出占用方后使用原端口。',
        ]
      : []),
    ...(!canRestart ? ['未能确认原服务已退出，无法安全地重新启动。'] : []),
    ...(exportDiagnostics ? ['可导出本次启动的脱敏诊断。' + uploadHint] : []),
    `日志目录：${resolvedLogDir}`,
    ...(canUseMemory ? ['临时内存存储只对本次启动生效：重启后历史与队列不会保留。'] : []),
    ...(canOfferSafeMode ? ['安全模式仅本次生效：不改动、不删除历史数据，并跳过插件与启动恢复。'] : []),
    ...(freshEpochChoice !== -1
      ? [
          '选择“保留旧数据，以全新数据空间启动”不会删除或改名任何旧文件：应用会改用全新的数据目录启动，旧数据仍保留在原处，之后可由 AI 助手协助迁移。',
        ]
      : []),
  ].join('\n\n');
  const options = {
    type: 'error',
    title: 'Clowder AI · 启动失败',
    message: readiness?.title ?? '服务启动失败',
    detail,
    buttons,
    defaultId,
    cancelId: quitIndex,
  };
  let result = await dialog.showMessageBox(options);
  for (;;) {
    if (exportIndex !== -1 && result.response === exportIndex) {
      await exportDiagnostics();
      result = await dialog.showMessageBox(options);
      continue;
    }
    if (logIndex !== -1 && result.response === logIndex) {
      try {
        await shell.openPath(resolvedLogDir);
      } catch {
        // The log folder is auxiliary; a failed open must not skip recovery or
        // silently end the failure dialog.
      }
      result = await dialog.showMessageBox(options);
      continue;
    }
    break;
  }
  if (portChoice !== -1 && result.response === portChoice) {
    const args = await recoverPorts(error.conflictingPorts);
    app.relaunch({ args });
    app.exit(0);
    return 'relaunch';
  }
  if (memoryChoice !== -1 && result.response === memoryChoice) {
    requestMemoryFallbackOnce(userDataRoot);
    app.relaunch();
    app.exit(0);
    return 'relaunch';
  }
  if (safeModeChoice !== -1 && result.response === safeModeChoice) {
    requestSafeModeOnce(userDataRoot);
    app.relaunch();
    app.exit(0);
    return 'relaunch';
  }
  if (freshEpochChoice !== -1 && result.response === freshEpochChoice) {
    try {
      // One-shot marker only: the next launch creates epochs/v<N+1> and seals the
      // old root as a read-only legacy source. Nothing is moved or deleted here.
      requestFreshEpochOnce(userDataRoot);
    } catch (writeError) {
      await dialog.showMessageBox({
        type: 'warning',
        title: 'Clowder AI · 启动失败',
        message: '无法创建全新数据空间',
        detail: `未能写入全新数据空间的启动标记，旧数据未做任何改动。请检查数据目录权限后重试：${writeError.message}`,
        buttons: ['确定'],
      });
      return 'quit';
    }
    app.relaunch();
    app.exit(0);
    return 'relaunch';
  }
  if (
    (retryChoice !== -1 && result.response === retryChoice) ||
    (closedChoice !== -1 && result.response === closedChoice)
  ) {
    app.relaunch();
    app.exit(0);
    return 'relaunch';
  }
  return 'quit';
}
function createNativeStartupRecovery({ app, dialog, shell, runtime, userDataRoot, safeMode = false }) {
  const { createStartupDiagnostics } = require('./startup-diagnostic-archive');
  const { recoverPortArguments } = require('./startup-port-recovery');
  const diagnostics = createStartupDiagnostics(runtime, {
    ...(userDataRoot ? { startupStatePath: path.join(userDataRoot, 'data', 'logs', 'startup-state.json') } : {}),
  });
  const recoverPorts = (conflicts) => recoverPortArguments(runtime, conflicts, process.argv.slice(1));
  const exportDiagnostics = async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出本次启动的脱敏诊断',
      defaultPath: `Clowder-AI-startup-${Date.now()}.zip`,
      filters: [{ name: 'ZIP', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return;
    try {
      await fs.promises.writeFile(filePath, diagnostics.archive());
    } catch {
      await dialog.showMessageBox({ type: 'warning', message: '无法保存诊断 ZIP，请选择其他可写位置。' });
      return;
    }
    await dialog.showMessageBox({
      type: 'info',
      title: 'Clowder AI',
      message: '脱敏诊断 ZIP 已保存',
      detail: uploadHint,
      buttons: ['确定'],
    });
  };
  return {
    diagnostics,
    exportDiagnostics,
    onRestartRefused: () =>
      dialog.showMessageBox({ type: 'warning', message: '未能确认原服务已退出。已取消重新启动，请查看桌面日志。' }),
    chooseSameInstance: async () => {
      const { response } = await dialog.showMessageBox({
        type: 'info',
        title: 'Clowder AI',
        message: '此安装的 Clowder AI 已在运行',
        detail: '继续使用已打开的窗口，或让这个实例正常关闭服务后重新启动。',
        buttons: ['切换到已有窗口', '安全关闭并重新启动'],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1 ? 'restart' : 'focus';
    },
    showFailure: async (message, error, canRestart, allowRetry = false) => {
      diagnostics.record('desktop', message);
      if (error?.startupReadiness) diagnostics.readinessFailure(error.startupReadiness);
      if (canRestart && !runtime.redirected && error?.conflictingPorts?.length) {
        const args = await recoverPorts(error.conflictingPorts).catch(() => null);
        if (args) {
          app.relaunch({ args });
          app.exit(0);
          return 'relaunch';
        }
      }
      return showStartupFailure({
        app,
        dialog,
        shell,
        message,
        error,
        userDataRoot,
        exportDiagnostics,
        canRestart,
        allowRetry,
        safeMode,
        summary: diagnostics.summary(error?.failedService || 'desktop'),
        recoverPorts,
      });
    },
  };
}
module.exports = { createStartupReporter, showStartupFailure, createNativeStartupRecovery };
