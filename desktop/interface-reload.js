const PREPARE = 'desktop-interface-reload:prepare';

function getLiveContents(window) {
  if (!window || window.isDestroyed()) return null;
  const contents = window.webContents;
  return contents && !contents.isDestroyed() ? contents : null;
}

function prepareRenderer(contents, MessageChannelMain, timeoutMs) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannelMain();
    const finish = (status) => {
      clearTimeout(timer);
      port1.close();
      resolve(status);
    };
    const timer = setTimeout(finish, timeoutMs);
    port1.once('message', ({ data }) => finish(data));
    port1.start();
    try {
      contents.postMessage(PREPARE, null, [port2]);
    } catch {
      port2.close();
      finish();
    }
  });
}

function reloadRenderer(contents, timeoutMs, retryUrl) {
  return new Promise((resolve) => {
    const finish = (loaded) => {
      clearTimeout(timer);
      contents.removeListener('did-finish-load', loadedPage);
      contents.removeListener('did-navigate', committedPage);
      contents.removeListener('did-fail-load', failedPage);
      contents.removeListener('render-process-gone', lostPage);
      contents.removeListener('destroyed', lostPage);
      resolve(loaded);
    };
    let errorResponse = false;
    const loadedPage = () => finish(!errorResponse);
    const lostPage = () => finish(false);
    const committedPage = (_event, _url, statusCode) => {
      errorResponse = statusCode >= 400;
    };
    const failedPage = (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) lostPage();
    };
    const timer = setTimeout(lostPage, timeoutMs);
    contents.once('did-finish-load', loadedPage);
    contents.on('did-navigate', committedPage);
    contents.on('did-fail-load', failedPage);
    contents.once('render-process-gone', lostPage);
    contents.once('destroyed', lostPage);
    try {
      if (retryUrl && (contents.isCrashed() || contents.getURL() !== retryUrl))
        void contents.loadURL(retryUrl).catch(lostPage);
      else contents.reloadIgnoringCache();
    } catch {
      lostPage();
    }
  });
}

function createInterfaceReloadHandler({ dialog, MessageChannelMain, prepareTimeoutMs = 5000, loadTimeoutMs = 30000 }) {
  const title = '重新加载界面';
  const blocked = {
    attachment: '还有未保存的附件。请回到对应会话处理附件，再重新加载。',
    draft: '草稿暂时无法保存。当前输入已保留，请稍后重试。',
    document: '协作文档仍在打开。请先保存修改并关闭文档，再重新加载。',
    file: '文件编辑器的修改还没有保存。请先保存或放弃修改，再重新加载。',
    busy: '输入或发送尚未完成。请完成当前操作，再重新加载。',
  };
  let inProgress = false;
  const handle = async (window, { rendererExited = false, reopenWindow } = {}) => {
    if (inProgress) return;
    inProgress = true;
    try {
      const contents = getLiveContents(window);
      if (!contents && !reopenWindow) {
        await dialog.showMessageBox({ type: 'info', title, message: '当前没有可重新加载的 Clowder AI 窗口。' });
        return;
      }
      const url = contents?.getURL();
      const crashed = rendererExited || contents?.isCrashed();
      const showNativeDialog = (options) =>
        !crashed && getLiveContents(window) ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
      if (contents || crashed) {
        const status = crashed ? undefined : await prepareRenderer(contents, MessageChannelMain, prepareTimeoutMs);
        if (!getLiveContents(window) && !reopenWindow) return;
        if (typeof status === 'string' && Object.hasOwn(blocked, status)) {
          await showNativeDialog({ type: 'info', title, message: blocked[status] });
          return;
        }
        if (status !== 'ready') {
          const { response } = await showNativeDialog({
            type: 'warning',
            title,
            message: crashed ? 'Clowder AI 界面已停止运行。' : '无法确认界面里是否有未保存的内容。',
            detail: '重新加载可能丢失文档修改、未发送的文字或附件。',
            buttons: ['先不重载', '仍然重新加载'],
            defaultId: 0,
            cancelId: 0,
          });
          if (response !== 1) return;
        }
      }
      const reload = (retryUrl) => {
        const liveContents = getLiveContents(window);
        return liveContents ? reloadRenderer(liveContents, loadTimeoutMs, retryUrl) : reopenWindow?.();
      };
      let loaded = await reload(crashed ? url : undefined);
      while (!loaded && (getLiveContents(window) || reopenWindow)) {
        const { response } = await showNativeDialog({
          type: 'error',
          title,
          message: '界面重新加载失败。请稍后重试。',
          buttons: ['关闭', '重试'],
          defaultId: 1,
          cancelId: 0,
        });
        if (response !== 1) return;
        loaded = await reload(url);
      }
      if (loaded && rendererExited && getLiveContents(window)) {
        window.show();
        window.focus();
      }
    } finally {
      inProgress = false;
    }
  };
  return handle;
}

module.exports = { createInterfaceReloadHandler };
