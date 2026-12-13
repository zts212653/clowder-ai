const { authorizeUpdate, describeClient } = require('./client-update-policy');
const { createClientUpdatePrimitives } = require('./client-update-primitives');
const { createRestartResume } = require('./restart-resume');
const { isTrustedSender, isTrustedWindow } = require('./update-prompt-controller');

const actions = { available: 'download', ready: 'restart', failed: 'retry' };

function createClientUpdateController(deps) {
  const { ipcMain, getMainWindow, trustedOrigin, request, dbg, startupReady, onReady } = deps;
  const resume = createRestartResume({ userDataRoot: deps.userDataRoot });
  let selection;
  let status = null;
  let busy = false;
  let sequence = 0;
  let lastPercent = -1;
  let pendingProgress;
  let presenting = false;
  let previousResult;
  let resultConsumed = false;
  const primitives = createClientUpdatePrimitives({
    ...deps,
    info: () => describeClient(deps),
    saveResume: (snapshot) => {
      if (snapshot !== undefined) return resume.save(snapshot);
      // Home and an empty workspace have no conversation to restore.
      resume.clear();
      return true;
    },
    clearResume: resume.clear,
    relaunch: () => deps.app.relaunch(),
    openPath: (path) => deps.shell.openPath(path),
    onProgress: async (state) => {
      if (state.phase !== 'downloading' && state.phase !== 'verifying') return;
      const percent = Math.round(state.progress * 100);
      if (state.phase === 'downloading' && lastPercent === percent) return;
      lastPercent = percent;
      // One RPC at a time. A burst of chunks only replaces the next frame.
      pendingProgress = state;
      if (presenting) return;
      presenting = true;
      try {
        while (pendingProgress) {
          const next = pendingProgress;
          pendingProgress = undefined;
          await present(next);
        }
      } finally {
        presenting = false;
      }
    },
  });

  function publish(value) {
    status = value;
    const window = getMainWindow();
    if (isTrustedWindow(window, trustedOrigin)) window.webContents.send('client-update:status', value);
  }

  async function present(state) {
    if (!['downloading', 'verifying'].includes(state.phase)) pendingProgress = undefined;
    const current = ++sequence;
    const view = await request('present', state, selection.lease).catch(() => null);
    if (current !== sequence) return;
    if (typeof view?.text !== 'string' || !view.text.trim() || view.text.length > 160 || /[\r\n]/.test(view.text)) {
      if (actions[state.phase]) fail();
      return;
    }
    // Bind actions to Desktop state, even if a provider requests a different one.
    const action = actions[state.phase];
    publish({
      text: view.text,
      ...(action ? { action } : {}),
      ...(state.phase === 'downloading' ? { progress: state.progress } : {}),
    });
  }

  function fail(text = '更新未完成 · 重试') {
    ++sequence;
    pendingProgress = undefined;
    selection = undefined;
    dbg('Client update failed. No further action will be taken without a new check.');
    publish({ text, action: 'retry' });
  }

  async function stage() {
    const { lease, plan } = selection;
    const version = plan.target.targetVersion;
    lastPercent = -1;
    await request('current', undefined, lease);
    // Electron 35 net.fetch cancels manual redirects. Node exposes Location
    // so Desktop can authorize the GitHub asset CDN before following a hop.
    const { target, fallback, policy } = await authorizeUpdate(selection, primitives.clientInfo(), globalThis.fetch);
    await primitives.downloadAndStage(target, policy).catch(async (error) => {
      if (!fallback) throw error;
      await request('current', undefined, lease);
      dbg('Fast runtime unavailable. Staging the verified full installer.');
      await primitives.downloadAndStage(fallback, policy);
    });
    await request('current', undefined, lease);
    await present({ phase: 'ready', version, progress: 1 });
  }

  function readResult() {
    if (previousResult !== undefined) return previousResult;
    const result = primitives.getLastUpgradeResult();
    // Keep paths and raw log details on the device. Both consumers receive
    // the same outcome, independent of which arrives first after startup.
    previousResult = result && {
      status: result.status,
      version: result.version,
      kind: result.kind,
      ...(result.status === 'success' ? {} : { message: '更新未完成，已恢复到可用版本' }),
    };
    if (previousResult && previousResult.status !== 'success') fail();
    return previousResult;
  }

  async function check({ manual }) {
    await startupReady;
    if (busy || (!manual && status?.action === 'restart')) return true;
    busy = true;
    try {
      const info = primitives.clientInfo();
      selection = await request('check', { info, manual, lastUpgradeResult: readResult() });
      ++sequence;
      if (!selection) {
        if (status) publish(null);
        return false;
      }
      if (manual && selection.plan.failure) {
        fail(selection.plan.failure === 'configuration' ? '请检查更新源配置 · 重试' : '无法读取更新源 · 重试');
        return true;
      }
      if (status?.action !== 'retry' || manual || selection.plan.target) publish(null);
      if (!selection.plan.target) return true;
      if (selection.plan.autoDownload === true) await stage();
      else await present({ phase: 'available', version: selection.plan.target.targetVersion });
    } catch {
      fail();
    } finally {
      busy = false;
    }
    return true;
  }

  async function act(action, snapshot) {
    if (action === 'ready') {
      onReady();
      publish(status);
      return;
    }
    if (busy) return;
    if (action === 'open-folder' && status?.action === 'retry') return primitives.openUpdatesFolder();
    if (!status?.action || status.action !== action) throw new Error('Unavailable update action');
    if (action === 'retry') return check({ manual: true });
    busy = true;
    try {
      if (action === 'download') await stage();
      if (action === 'restart') {
        await present({ phase: 'applying', version: selection.plan.target.targetVersion });
        await request('current', undefined, selection.lease);
        await primitives.applyAndRestart(snapshot);
      }
    } catch {
      fail();
    } finally {
      busy = false;
    }
  }

  const handlers = {
    'client-update:action': act,
    'client-update:resume': async () => {
      await startupReady;
      return resume.consume();
    },
    'client-update:result': async () => {
      await startupReady;
      if (resultConsumed) return null;
      resultConsumed = true;
      return readResult();
    },
  };
  for (const [name, handle] of Object.entries(handlers)) {
    ipcMain.handle(name, (event, ...args) => {
      if (!isTrustedSender(event, getMainWindow(), trustedOrigin)) throw new Error('Untrusted update sender');
      return handle(...args);
    });
  }
  return { check, dispose: () => Object.keys(handlers).forEach((name) => ipcMain.removeHandler(name)) };
}

module.exports = { createClientUpdateController };
