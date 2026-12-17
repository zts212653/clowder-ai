const failureStages = {
  preparing: '启动前检查',
  storage: '连接本地存储',
  services: '启动本地服务',
  interface: '打开工作区',
};

function createStartupSplashStatus(getWindow, { redisPort, frontendPort, apiPort, portRecoveryNotice }, diagnostics) {
  let status = {
    stage: 'preparing',
    notice: portRecoveryNotice || '',
    services: [
      { name: 'Redis', port: redisPort, state: 'waiting' },
      { name: 'Web', port: frontendPort, state: 'waiting' },
      { name: 'API', port: apiPort, state: 'waiting' },
    ],
    failureStep: '',
  };
  function publish() {
    const window = getWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    try {
      window.webContents.send('splash-status', status);
    } catch {
      // The replayable snapshot is still available if the splash closed in transit.
    }
  }
  const serviceCallbacks = {
    onStartupStage(stage = status.stage, notice = status.notice) {
      diagnostics?.record('desktop', stage);
      const failureStep = stage === 'failed' ? status.failureStep || failureStages[status.stage] : status.failureStep;
      status = { ...status, stage, notice, failureStep };
      publish();
    },
    onStartupService(name, state, reason = '启动未完成') {
      const services = status.services.map((service) => (service.name === name ? { ...service, state } : service));
      const failed = state === 'failed' && services.find((service) => service.name === name);
      const failureStep = failed ? `${failed.name} · 端口 ${failed.port} · ${reason}` : status.failureStep;
      status = { ...status, services, failureStep };
      publish();
    },
  };
  return { getStatus: () => status, serviceCallbacks };
}

module.exports = { createStartupSplashStatus };
