const fs = require('node:fs');
const path = require('node:path');
const { requestMemoryFallbackOnce } = require('./memory-fallback-consent');

/** Written before UI prompts so supervisors can observe failure without inspecting native dialogs. */
function createStartupReporter(logDir) {
  const startedAt = Date.now();
  fs.mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, 'startup-state.json');
  return (phase, message, diagnostics) => {
    const state = {
      version: 1,
      pid: process.pid,
      phase,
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
}) {
  const resolvedLogDir = logDir ?? path.join(userDataRoot, 'data', 'logs');
  // Memory storage is a degraded mode, so it is offered only when the failure
  // itself says consent is possible, and the choice applies to a single launch.
  const canUseMemory = Boolean(canRestart && error?.recovery?.allowMemoryOnce && app && userDataRoot);
  const portConflict = Boolean(canRestart && app && error?.code === 'DESKTOP_PORT_CONFLICT');
  const buttons = portConflict
    ? ['打开日志目录', '已关闭占用方，重启桌面版', '退出桌面版，保留原服务']
    : canUseMemory
      ? ['打开日志目录', '仅本次使用内存存储并重启', '退出']
      : ['打开日志目录', '退出'];
  const quitIndex = buttons.length - 1;
  const portIndex =
    canRestart && error?.conflictingPorts?.length && recoverPorts ? buttons.push('自动选择空闲端口并重启') - 1 : -1;
  const exportIndex = exportDiagnostics ? buttons.push('导出脱敏诊断 ZIP') - 1 : -1;
  const detail = [
    message,
    ...(summary ? [summary] : []),
    ...(portConflict
      ? [
          portIndex === -1
            ? '如需使用原端口，请先确认占用方并正常退出。'
            : '可以为本次启动自动选择空闲端口，也可以正常退出占用方后使用原端口。',
        ]
      : []),
    ...(!canRestart ? ['未能确认原服务已退出，无法安全地重新启动。'] : []),
    `日志目录：${resolvedLogDir}`,
    ...(canUseMemory ? ['临时内存存储只对本次启动生效：重启后历史与队列不会保留。'] : []),
  ].join('\n\n');
  const options = {
    type: 'error',
    title: 'Clowder AI - Startup Error',
    message: '服务启动失败',
    detail,
    buttons,
    defaultId: portConflict ? quitIndex : 0,
    cancelId: quitIndex,
  };
  let result = await dialog.showMessageBox(options);
  while (exportIndex !== -1 && result.response === exportIndex) {
    await exportDiagnostics();
    result = await dialog.showMessageBox(options);
  }
  if (portIndex !== -1 && result.response === portIndex) {
    const args = await recoverPorts(error.conflictingPorts);
    app.relaunch({ args });
    app.exit(0);
    return 'relaunch';
  }
  if (result.response === 0) {
    await shell.openPath(resolvedLogDir);
    return 'quit';
  }
  if ((canUseMemory || portConflict) && result.response === 1) {
    if (canUseMemory) requestMemoryFallbackOnce(userDataRoot);
    app.relaunch();
    app.exit(0);
    return 'relaunch';
  }
  return 'quit';
}
function createNativeStartupRecovery({ app, dialog, shell, runtime, userDataRoot }) {
  const { createStartupDiagnostics } = require('./startup-diagnostic-archive');
  const { recoverPortArguments } = require('./startup-port-recovery');
  const diagnostics = createStartupDiagnostics(runtime);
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
    }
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
    showFailure: async (message, error, canRestart) => {
      diagnostics.record('desktop', error.message);
      if (canRestart && !runtime.redirected && error.conflictingPorts?.length) {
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
        summary: diagnostics.summary(error.failedService || 'desktop'),
        recoverPorts,
      });
    },
  };
}
module.exports = { createStartupReporter, showStartupFailure, createNativeStartupRecovery };
