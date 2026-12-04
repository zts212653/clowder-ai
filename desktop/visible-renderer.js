const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const { occupiedDesktopPorts } = require('./startup-services');

/** Resolve after the owned navigation produces its first visible frame. */
function showVisibleRenderer({ window, url, startupId, onVisible, signal, timeoutMs = 60_000 }) {
  return new Promise((resolve, reject) => {
    let webRequest;
    let navigationDebugger;
    let verified = false;
    let conflict;
    const startupUrl = new URL(url);
    const foreignResponse = (otherDesktop) =>
      occupiedDesktopPorts(`Web ${startupUrl.port}`, otherDesktop ? undefined : ['frontendPort']);
    const cleanup = () => {
      clearTimeout(timer);
      webRequest?.onBeforeSendHeaders(null);
      webRequest?.onHeadersReceived(null);
      webRequest = null;
      if (navigationDebugger?.isAttached()) navigationDebugger.detach();
      navigationDebugger = null;
      window.removeListener('ready-to-show', ready);
      window.removeListener('closed', closed);
      window.webContents.removeListener('did-fail-load', failed);
      window.webContents.removeListener('render-process-gone', gone);
      signal?.removeEventListener('abort', aborted);
    };
    const fail = (error) => {
      cleanup();
      reject(conflict ?? error);
    };
    const ready = () => {
      if (startupId && window.webContents.getURL() === 'about:blank') return;
      cleanup();
      try {
        signal?.throwIfAborted();
        if (startupId && !verified) throw conflict ?? foreignResponse();
        onVisible();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    const closed = () => fail(new Error('Renderer closed before becoming visible'));
    const failed = (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame !== false) fail(new Error(`Renderer load failed (code ${code})`));
    };
    const gone = () => fail(new Error('Renderer exited before becoming visible'));
    const aborted = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error(`Renderer did not become visible within ${timeoutMs}ms`)), timeoutMs);
    window.on('ready-to-show', ready);
    window.once('closed', closed);
    window.webContents.on('did-fail-load', failed);
    window.webContents.once('render-process-gone', gone);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) {
      aborted();
      return;
    }
    const load = async () => {
      if (!startupId) {
        await window.loadURL(url);
        return;
      }
      // Use a new URL and bypass existing service workers for this navigation only.
      startupUrl.searchParams.set('__clowder_desktop_launch', randomUUID());
      const filter = { urls: [`${startupUrl.origin}/*`] };
      const isNavigation = (details) =>
        details.resourceType === 'mainFrame' && details.webContentsId === window.webContents.id;
      webRequest = window.webContents.session.webRequest;
      webRequest.onBeforeSendHeaders(filter, (details, callback) => {
        if (isNavigation(details)) details.requestHeaders['x-clowder-desktop-probe'] = '1';
        callback({ requestHeaders: details.requestHeaders });
      });
      webRequest.onHeadersReceived(filter, (details, callback) => {
        if (!isNavigation(details)) {
          callback({});
          return;
        }
        const id = Object.entries(details.responseHeaders ?? {}).find(
          ([name]) => name.toLowerCase() === 'x-clowder-desktop-startup-id',
        )?.[1];
        const owned = id?.length === 1 && id[0] === startupId;
        if (!owned) conflict = foreignResponse(Boolean(id));
        verified = owned && details.statusCode >= 200 && details.statusCode < 300;
        callback({ cancel: !owned });
      });
      const debuggerClient = window.webContents.debugger;
      debuggerClient.attach('1.3');
      navigationDebugger = debuggerClient;
      await debuggerClient.sendCommand('Network.enable');
      await debuggerClient.sendCommand('Network.setBypassServiceWorker', { bypass: true });
      if (!navigationDebugger) return;
      const { errorText } = await debuggerClient.sendCommand('Page.navigate', { url: startupUrl.href });
      if (errorText) throw new Error(errorText);
    };
    void load().catch(fail);
  });
}
// Inline so the recovery surface can paint when the packaged HTML is unavailable.
const splashFallbackUrl = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>Clowder AI</title>
<script>if (location.hash === '#dark') document.documentElement.dataset.theme = 'dark';</script>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #fffbf6; color: #141413; font: 14px/1.55 Inter, "Segoe UI", "Noto Sans CJK SC", sans-serif; }
  main { width: min(100% - 64px, 300px); }
  h1 { margin: 0 0 16px; font: 400 28px/1.2 "Source Serif 4", Georgia, serif; }
  .progress { height: 3px; border-radius: 4px; overflow: hidden; background: #f3e3da; }
  .progress::before { content: ""; display: block; width: 38%; height: 100%; border-radius: inherit;
    background: #b05f45; animation: working 1.6s ease-in-out infinite alternate; }
  .failed .progress::before { width: 100%; background: #c64545; animation: none; }
  #status { margin: 12px 0 0; font-weight: 600; }
  #notice { margin: 8px 0 0; color: #8f4730; font-size: 13px; }
  #detail { margin: 4px 0 0; color: #5f5d57; min-height: 2.5em; font-size: 13px; }
  [data-theme=dark] body { background: #181715; color: #faf9f5; }
  [data-theme=dark] .progress { background: #34322d; }
  [data-theme=dark] .progress::before { background: #cc785c; }
  [data-theme=dark] .failed .progress::before { background: #e06b6b; }
  [data-theme=dark] #notice { color: #efaa91; }
  [data-theme=dark] #detail { color: #a09d96; }
  #services { list-style: none; padding: 0; margin: 12px 0 0; font-size: 13px; }
  #services li { display: grid; grid-template-columns: 42px 1fr auto; align-items: baseline; gap: 8px; padding: 3px 0; }
  #services li span:last-child { font-weight: 600; }
  #services li span:nth-child(2) { color: #5f5d57; font-variant-numeric: tabular-nums; }
  #services li[data-state=ready] span:last-child { color: #367446; }
  #services li[data-state=failed] span:last-child, #failure-step { color: #c64545; }
  #failure-step { margin: 8px 0 0; font-size: 13px; font-weight: 600; }
  [data-theme=dark] #services li span:nth-child(2) { color: #a09d96; }
  [data-theme=dark] #services li[data-state=ready] span:last-child { color: #6fbf80; }
  [data-theme=dark] #services li[data-state=failed] span:last-child, [data-theme=dark] #failure-step { color: #e06b6b; }
  @keyframes working { to { transform: translateX(163%); } }
  @media (prefers-reduced-motion: reduce) { .progress::before { animation: none; } }
</style>
<main>
  <h1>Clowder AI</h1>
  <div class="progress" aria-hidden="true"></div>
  <ul id="services" aria-label="本地服务"></ul>
  <section role="status">
    <p id="status">正在准备工作区</p>
    <p id="failure-step" hidden></p>
    <p id="detail"></p>
    <p id="notice" hidden></p>
  </section>
</main>
<script>
  const stages = {
    preparing: '正在准备工作区',
    storage: '正在连接本地存储',
    services: '正在启动本地服务',
    interface: '正在打开工作区',
    failed: '启动失败',
  };
  const status = document.getElementById('status');
  const detail = document.getElementById('detail');
  const noticeText = document.getElementById('notice');
  const serviceLabels = {
    waiting: '等待启动', starting: '启动中', ready: '可用',
    failed: '失败', cancelled: '已取消', degraded: '临时内存',
  };
  const serviceList = document.getElementById('services');
  const failure = document.getElementById('failure-step');
  const slow = setTimeout(() => {
    detail.textContent = '这次启动较慢，完成后会自动打开工作区。';
  }, 12000);
  window.desktopBridge?.onStatus(({ stage, notice, services = [], failureStep }) => {
    if (services.length) {
      serviceList.replaceChildren(...services.map(({ name, port, state }) => {
        const row = document.createElement('li');
        row.dataset.state = state;
        const serviceLabel = stage === 'failed' && state === 'ready' ? '已通过检查' : serviceLabels[state];
        for (const label of [name, '端口 ' + port, serviceLabel]) {
          const text = document.createElement('span');
          text.textContent = label;
          row.append(text);
        }
        return row;
      }));
    }
    if (failureStep) {
      failure.hidden = false;
      failure.textContent = '最近失败：' + failureStep;
    }
    noticeText.textContent = notice ?? '';
    noticeText.hidden = !notice;
    if (!Object.hasOwn(stages, stage)) return;
    status.textContent = stages[stage];
    if (stage === 'failed') {
      clearTimeout(slow);
      document.body.classList.add('failed');
      detail.textContent = '请在启动提示中查看日志或选择恢复操作。';
    }
  });
</script></html>`)}`;

const splashBackground = (colorMode) => (colorMode === 'dark' ? '#181715' : '#fffbf6');

function createStartupSplash(
  BrowserWindow,
  apiOrigin,
  { getStatus, onVisible, onError, onFatal, onMilestone, timeoutMs = 1_500, colorMode = 'light' } = {},
) {
  const window = new BrowserWindow({
    width: 420,
    height: 320,
    frame: false,
    resizable: false,
    transparent: false,
    show: false,
    backgroundColor: splashBackground(colorMode),
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--cat-cafe-api-origin=${apiOrigin}`],
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.center();
  const contents = window.webContents;
  let closing = false;
  let painted = false;
  let loaded = false;
  let recovering = false;
  const isOpen = () => !closing && !window.isDestroyed();
  const canPresent = () => isOpen() && !contents.isDestroyed();
  const cancel = () => {
    closing = true;
    clearTimeout(deadline);
  };
  // Electron can reject loadFile while closing has started but isDestroyed() is still false.
  window.once('close', cancel);
  window.once('closed', cancel);
  contents.on('did-finish-load', () => {
    if (getStatus && canPresent()) contents.send('splash-status', getStatus());
  });
  const present = () => {
    if (!canPresent()) return;
    clearTimeout(deadline);
    window.show();
    onVisible?.(recovering ? 'fallback' : 'local');
  };
  const fatal = (error) => {
    if (isOpen()) return onFatal?.(error);
  };
  const recover = async (error) => {
    if (!isOpen() || recovering) return;
    recovering = true;
    clearTimeout(deadline);
    if (contents.isDestroyed()) throw error;
    onError?.(error);
    await window.loadURL(colorMode === 'dark' ? splashFallbackUrl + '#dark' : splashFallbackUrl);
    if (!canPresent()) return;
    // A cancelled or error document can already have consumed ready-to-show.
    await contents.executeJavaScript(
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))',
    );
    present();
  };
  const deadline = setTimeout(() => {
    onMilestone?.('splash-timeout');
    void recover(new Error('Startup splash did not become visible in time')).catch(fatal);
  }, timeoutMs);
  window.once('ready-to-show', () => {
    onMilestone?.('splash-ready-to-show');
    painted = true;
    if (loaded && !recovering) present();
  });
  void window
    .loadFile(path.join(__dirname, 'splash.html'), { hash: colorMode })
    .then(() => {
      onMilestone?.('splash-local-load-complete');
      loaded = true;
      if (painted && !recovering) present();
    }, recover)
    .catch(fatal);
  return window;
}

// Give the first frame a chance to reach the desktop before synchronous resource preflight.
async function waitForStartupSplash(window, signal, timeoutMs = 2_500) {
  if (!window || window.isDestroyed() || window.isVisible() || signal.aborted) return;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    await once(window, 'show', { signal: bounded });
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  }
}

function createHiddenMainWindow(BrowserWindow, apiOrigin, appOrigin, colorMode = 'light') {
  return new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Clowder AI',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    show: false,
    backgroundColor: splashBackground(colorMode),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--cat-cafe-api-origin=${apiOrigin}`, `--cat-cafe-app-origin=${appOrigin}`],
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
}

module.exports = { createHiddenMainWindow, createStartupSplash, showVisibleRenderer, waitForStartupSplash };
