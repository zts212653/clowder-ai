/* 平台适配 · 网页：平台的能力（剪贴板、下载、选文件、通知、窗口、主题包 YAML 的读写）由这一层接到引擎的平台口上（engine/platform.js 的 platformProvide）。
   安装包（桌面）只换这一层。网页里能力条件 app.desktop 决定是否出现桌面版的部分（系统配置里的“桌面更新”一节）。 */
'use strict';
WHEN['app.desktop'] = function () { return true; };
/* 用户素材独立保存，个人外观偏好只保存素材 id；完整图片不进入 CSS 变量或 localStorage。 */
let assetDb;
function webAssetDb() {
  if (!assetDb) assetDb = new Promise(function (resolve, reject) {
    const r = indexedDB.open('clowder-assets', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('assets'); };
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); assetDb = null; };
  });
  return assetDb;
}
async function webAsset(id, value) {
  const db = await webAssetDb();
  return new Promise(function (resolve, reject) {
    const tx = db.transaction('assets', value === undefined ? 'readonly' : 'readwrite'), st = tx.objectStore('assets');
    const r = value === undefined ? st.get(id) : st.put(value, id);
    tx.oncomplete = function () { resolve(r.result); };
    tx.onabort = tx.onerror = function () { reject(tx.error); };
  });
}
const WEB_ASSETS = {};
async function webAssetGet(id) {
  if (WEB_ASSETS[id]) return WEB_ASSETS[id];
  const stored = await webAsset(id); if (!stored) return;
  const data = typeof stored.src === 'string' ? await fetch(stored.src).then(function (r) { return r.blob(); }) : stored.src;   /* 存 Blob；data URL 先转成 Blob——完整图片不能进 CSS 变量 */
  return WEB_ASSETS[id] = Object.assign({}, stored, { src: URL.createObjectURL(data) });
}
async function webAssetPut(id, value) {
  const data = await fetch(value.src).then(function (r) { return r.blob(); });
  await webAsset(id, Object.assign({}, value, { src: data }));   /* 直接存 Blob（不转 base64：小三分之一，读的时候也不用再解码） */
  if (WEB_ASSETS[id]) URL.revokeObjectURL(WEB_ASSETS[id].src);
  return WEB_ASSETS[id] = Object.assign({}, value, { src: URL.createObjectURL(data) });
}
async function webAssetRemove(id) {
  const db = await webAssetDb();
  await new Promise(function (resolve, reject) { const tx = db.transaction('assets', 'readwrite'); tx.objectStore('assets').delete(id); tx.oncomplete = resolve; tx.onabort = tx.onerror = function () { reject(tx.error); }; });
  if (WEB_ASSETS[id]) URL.revokeObjectURL(WEB_ASSETS[id].src);
  delete WEB_ASSETS[id];
}
/* 正文里的公式（KaTeX）和 Mermaid 图：第一次用到时加载 */
let webKatex = null, webMermaid = null, webMermaidN = 0;
function webRichRender(kind, src, inline) {
  if (kind === 'math') {
    webKatex = webKatex || import('https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.mjs').then(function (m) { return m.default; });
    return webKatex.then(function (k) { return k.renderToString(src, { displayMode: !inline, throwOnError: true, output: 'mathml' })   /* 只出 MathML：浏览器原生画公式，不用额外样式和字体 */; });
  }
  webMermaid = webMermaid || import('https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs').then(function (m) { m.default.initialize({ startOnLoad: false, theme: document.documentElement.dataset.mode === 'dark' ? 'dark' : 'neutral' }); return m.default; });
  return webMermaid.then(function (m) { return m.render('md-mermaid-' + (++webMermaidN), src); }).then(function (r) { return r.svg; });
}
/* 终端：xterm（第一次用到时加载，连同它自己的样式） */
let webXterm = null;
function webTerminal(el, o) {
  webXterm = webXterm || Promise.all([import('https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.mjs'), import('https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.mjs'), new Promise(function (resolve) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css'; l.onload = l.onerror = resolve; document.head.appendChild(l); })]);
  return webXterm.then(function (m) {
    const term = new m[0].Terminal(o), fit = new m[1].FitAddon(); term.loadAddon(fit); term.open(el);
    return { write: function (d) { term.write(d); }, reset: function () { term.reset(); }, set: function (x) { Object.assign(term.options, x); }, fit: function () { fit.fit(); },
      onData: function (fn) { term.onData(fn); }, onResize: function (fn) { term.onResize(fn); }, dispose: function () { term.dispose(); } };
  });
}
/* 只在浏览器已授予读取权限时比对本次写入。不要弹出读权限请求或保留剪贴板内容。 */
async function webClipboardMatches(text) {
  if (!navigator.clipboard?.readText || !navigator.permissions?.query) return true;
  const access = await navigator.permissions.query({ name: 'clipboard-read' }).catch(() => null);
  if (access?.state !== 'granted') return true;
  const result = await navigator.clipboard.readText();
  return result.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n');
}
platformProvide({
  richRender: webRichRender,
  terminal: webTerminal,
  assets: { get: webAssetGet, put: webAssetPut, remove: webAssetRemove },
  clipboard: async function (text) {
    if (typeof text !== 'string' || !text) throw new Error(tc('platform.clipboardFailed'));
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); if (await webClipboardMatches(text)) return; }
      catch { /* Some WebViews only support selection-based copying. */ }
    }
    const previous = document.activeElement;
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none';
    document.body.appendChild(field);
    try {
      field.focus({ preventScroll: true });
      field.select();
      if (document.execCommand?.('copy') && await webClipboardMatches(text)) return;
    } catch { /* Report the same error if the selection API is unavailable. */ }
    finally {
      field.remove();
      previous?.focus?.({ preventScroll: true });
    }
    throw new Error(tc('platform.clipboardFailed'));
  },
  /* PNG 图片（base64）写进剪贴板：内容来自插件面板，这里校验一次（PNG、不超过 8 MB） */
  clipboardImage: function (base64) {
    const bytes = /^[A-Za-z0-9+/]*={0,2}$/.test(base64 || '') ? Uint8Array.from(atob(base64), function (c) { return c.charCodeAt(0); }) : new Uint8Array(0);
    if (bytes.length > 8000000 || ![137, 80, 78, 71, 13, 10, 26, 10].every(function (v, i) { return bytes[i] === v; })) return Promise.reject(new Error(tc('platform.clipboardImage.invalid')));
    return navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
  },
  download: function (name, text, type) {
    const a = document.createElement('a');
    let objectUrl;
    try {
      if (typeof text !== 'object') objectUrl = URL.createObjectURL(new Blob([text], { type: type || 'text/plain' }));
      a.href = objectUrl || text.url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
    } catch {
      /* 下载不可用时忽略 */
    } finally {
      a.remove();
      if (objectUrl) setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
    }
  },
  pickFiles: function (accept, fn) { const i = document.createElement('input'); i.type = 'file'; i.multiple = true; if (accept) i.accept = accept; i.addEventListener('change', function () { if (i.files && i.files.length) fn(Array.from(i.files)); }); i.click(); },
  pickFile: function (accept, fn) { const i = document.createElement('input'); i.type = 'file'; if (accept) i.accept = accept; i.addEventListener('change', function () { if (i.files && i.files[0]) fn(i.files[0]); }); i.click(); },
  notify: function (title, body) { try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(title, { body: body }); } catch (e) { /* 通知不可用时忽略 */ } },
  /* 用 HTTP 局域网地址打开时没有 crypto.randomUUID（只在安全来源里有）：用随机字节拼一个 v4 */
  uuid: function () {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const x = Array.from(b, function (n) { return n.toString(16).padStart(2, '0'); }).join('');
    return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
  },
  window: function () { /* 网页里没有窗口控制 */ }
});
