/* 边界：引擎只放机制与时机，不认任何具体名字、不为单个位置打补丁 */
/* ═════════════ 自定义主题的文档：一棵树（引擎，纯函数） ═════════════
   full = { layout: { tree（整棵容器树）, open }, slots: { 内容容器 id: 改过的那份 }, views: { 视图 id: 改过的那份 }, tokens, style }：
   没改过的内容容器、视图直接用主题声明的（tree.js pdlEffectiveSync）。旁边存着基线快照 base = { v, tree, slots, views }——
   只记被改过的那几个根原来的样子。升级（主题的基线版本变了）：每个改过的根算一遍差异（按节点 id：拿掉 / 加上 / 挪动 / 改属性），
   套到新版本的同一个根上；找不到目标的改动作废（记进 dropped），套不上就把文档存档、直接用新基线。
   之前那种按插槽存键列表的文档（有 place）不再读：作废（都是测试数据）。 */
'use strict';

const PDL_BASE_VERSION = 4;
/* 一个根当前在主题里的样子（升级、新建快照都从这里取；插件插进来的不算） */
function pdlRootNow(kind, rid) { if (kind === 'tree') return PDL_LAYOUT.tree; const r = (PDL_BASE[kind] || {})[rid]; return r ? JSON.parse(JSON.stringify(r, function (k, v) { return Array.isArray(v) ? v.filter(function (x) { return !(x && x.ins); }) : v; })) : null; }   /* 只有主题自己的：插件插进去的节点不算（它们落在生效的那份上） */
/* 文档里改过的根都在快照里有一份原样（第一次改它时记下） */
function pdlBaseFill(full, base) {
  base.slots = base.slots || {}; base.views = base.views || {};
  if (full.layout && full.layout.tree && !base.tree) base.tree = pdlClone(PDL_LAYOUT.tree);
  ['slots', 'views'].forEach(function (kind) { Object.keys(full[kind] || {}).forEach(function (rid) { if (!(rid in base[kind])) { const r = pdlRootNow(kind, rid); base[kind][rid] = r ? pdlClone(r) : null; } }); });
}
/* ── 一个根里的节点：id → { node, parent（所在容器的 id）, prev（前一个兄弟的 id） } ── */
function pdlTreeFlat(root) {
  const out = {};
  const walk = function (x, parent) {
    if (!x || typeof x !== 'object') return;
    PDL_INS_LISTS.forEach(function (k) {
      if (!Array.isArray(x[k])) return;
      let prev = null;
      x[k].forEach(function (y) { if (!y || typeof y !== 'object') return; const id = pdlNodeId(y); if (id) { out[id] = { node: y, parent: parent, list: k, prev: prev }; prev = id; } walk(y, id || parent); });
    });
    Object.keys(x).forEach(function (k) { const v = x[k]; if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, parent); });
  };
  walk(root, '#root');
  return out;
}
function pdlOwnProps(n) { const o = {}; Object.keys(n).forEach(function (k) { if (!Array.isArray(n[k]) && !(n[k] && typeof n[k] === 'object' && pdlTreeFlatHas(n[k]))) o[k] = n[k]; }); return o; }
function pdlTreeFlatHas(x) { return Object.keys(pdlTreeFlat(x)).length > 0; }
/* ── 差异：user 相对 base 的改动（一个根）── */
function pdlTreeDiff(user, base) {
  const u = pdlTreeFlat(user), b = pdlTreeFlat(base), ops = [];
  Object.keys(b).forEach(function (id) { if (!u[id]) ops.push({ op: 'remove', id: id }); });
  Object.keys(u).forEach(function (id) {
    const x = u[id], y = b[id];
    if (!y) { ops.push({ op: 'add', id: id, node: pdlClone(x.node), parent: x.parent, list: x.list, after: x.prev }); return; }
    if (x.parent !== y.parent || x.prev !== y.prev) ops.push({ op: 'move', id: id, parent: x.parent, list: x.list, after: x.prev });
    const pu = pdlOwnProps(x.node), pb = pdlOwnProps(y.node), set = {};
    Object.keys(pu).concat(Object.keys(pb)).forEach(function (k) { if (JSON.stringify(pu[k]) !== JSON.stringify(pb[k])) set[k] = k in pu ? pu[k] : null; });
    if (Object.keys(set).length) ops.push({ op: 'set', id: id, props: set });
  });
  return ops;
}
/* ── 套用：把改动逐条套到一个根的拷贝上；目标已不存在的作废（记进 dropped） ── */
function pdlTreeApply(ops, root) {
  const r = pdlClone(root), dropped = [];
  const listOf = function (parent, k) { if (parent === '#root') return r[k] || (r[k] = []); const f = pdlTreeFlat(r)[parent]; return f ? f.node[k] || (f.node[k] = []) : null; };
  const take = function (id) { const f = pdlTreeFlat(r)[id]; if (!f) return null; const list = f.parent === '#root' ? r[f.list] : pdlTreeFlat(r)[f.parent].node[f.list]; return list.splice(list.indexOf(f.node), 1)[0]; };
  const put = function (op, n) { const list = listOf(op.parent, op.list); if (!list) return false; pdlKidsPlace(list, n, op.after === null ? null : op.after); return true; };
  ops.forEach(function (op) {
    if (op.op === 'remove') { if (!take(op.id)) dropped.push(op); return; }
    if (op.op === 'add') { if (pdlTreeFlat(r)[op.id] || !put(op, pdlClone(op.node))) dropped.push(op); return; }
    if (op.op === 'move') { const n = take(op.id); if (!n || !put(op, n)) dropped.push(op); return; }
    if (op.op === 'set') { const f = pdlTreeFlat(r)[op.id]; if (!f) { dropped.push(op); return; } Object.keys(op.props).forEach(function (k) { if (op.props[k] == null) delete f.node[k]; else f.node[k] = op.props[k]; }); }
  });
  return { root: r, dropped: dropped };
}
/* ── 升级：每个改过的根按差异套到新版本上 ── */
/* 一份基线快照里有、现在的主题里哪都没有的节点：主题删掉了它，用户对它的改动（包括跨容器挪过去的那份）一起作废 */
function pdlGoneIds(base) {
  const ids = function (roots) { const out = {}; roots.forEach(function (r) { if (r) Object.assign(out, pdlTreeFlat(r)); }); return out; };
  const kinds = ['slots', 'views'], was = ids([base.tree].concat([].concat.apply([], kinds.map(function (k) { return Object.values(base[k] || {}); }))));
  const now = ids([PDL_LAYOUT.tree].concat([].concat.apply([], kinds.map(function (k) { return Object.keys(PDL_BASE[k] || {}).map(function (rid) { return pdlRootNow(k, rid); }); }))));
  return Object.keys(was).filter(function (id) { return !now[id]; });
}
/* 快照和现在的主题一样（同一版、内容没变）：不用升级 */
function pdlBaseSame(base) {
  const same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
  return base.v === PDL_BASE_VERSION && (!base.tree || same(base.tree, PDL_LAYOUT.tree)) && ['slots', 'views'].every(function (k) { return Object.keys(base[k] || {}).every(function (rid) { return base[k][rid] === null || same(base[k][rid], pdlRootNow(k, rid)); }); });
}
function pdlUpgrade(user) {
  const full = pdlClone(user.full), base = user.base, nb = { v: PDL_BASE_VERSION, slots: {}, views: {} }, dropped = [], gone = pdlGoneIds(base);
  const diff = function (u, b) { return pdlTreeDiff(u, b).filter(function (op) { if (op.op === 'add' && gone.indexOf(op.id) >= 0) { dropped.push(op); return false; } return true; }); };
  if (full.layout && full.layout.tree) { const r = pdlTreeApply(diff(full.layout.tree, base.tree || PDL_LAYOUT.tree), PDL_LAYOUT.tree); full.layout.tree = r.root; nb.tree = pdlClone(PDL_LAYOUT.tree); dropped.push.apply(dropped, r.dropped); }
  ['slots', 'views'].forEach(function (kind) {
    Object.keys(full[kind] || {}).forEach(function (rid) {
      const now = pdlRootNow(kind, rid), was = (base[kind] || {})[rid];
      if (!was) { nb[kind][rid] = null; return; }   /* 用户自己加的根（自己的容器）：原样留着 */
      if (!now) { delete full[kind][rid]; return; }   /* 这一版主题里没有了 */
      const r = pdlTreeApply(diff(full[kind][rid], was), now); full[kind][rid] = r.root; nb[kind][rid] = pdlClone(now); dropped.push.apply(dropped, r.dropped);
    });
  });
  return { full: full, base: nb, dropped: dropped };
}
/* 上限（spec 主题文档）：只在导入主题、登记插件片段时校验一次 */
const PDL_LIMIT = { depth: 256, nodes: 65536 };
function pdlLimitWhy(x) {
  let nodes = 0, deep = 0;
  const walk = function (v, d) { if (!v || typeof v !== 'object') return; if (d > deep) deep = d; if (Array.isArray(v)) { v.forEach(function (y) { walk(y, d); }); return; } nodes += 1; if (v.type === 'frame') return; Object.keys(v).forEach(function (k) { walk(v[k], d + 1); }); };
  walk(x, 0);
  return deep > PDL_LIMIT.depth ? 'depth' : nodes > PDL_LIMIT.nodes ? 'nodes' : '';
}

/* ═════════════ 主题：系统主题 + 自定义主题 ═════════════
   系统主题（系统主题 1 / 2）不可改：就是基线（加各自的皮肤），随基线一起更新。
   自定义主题 = 一份完整文档 + 它派生自的基线快照。在系统主题上做任何调整（编辑布局、显示 / 隐藏、主题计算器）
   都会自动复制出一份（名字同原主题，重名加序号），改动落在它上面（不打断，给一条可撤销的提示）；在自定义主题上就直接改它。
   恢复 = 切回某个系统主题；自定义主题一直留在列表里，什么都不会丢。 */
/* 每套主题只有一套配色（palette：浅色、深色两个变体由它推出）和一个强调色（在配色的值里，主题计算器改它）。
   外观（自动 / 浅色 / 深色）是用户偏好，不属于主题。系统主题 1 = 奶油配色，系统主题 2 = 石墨配色；主题插件带来的主题也是只读主题（id 'pack:…'，配色是插件给的值） */
const PDL_SYS_THEMES = [];   /* 系统主题描述由当前主题的数据登记。 */
function pdlPackThemes() { return THEME_SRC.packs().map(function (t) { return { id: 'pack:' + t.id, name: t.name, src: t.src, skin: 'default', palette: t.id }; }); }
/* 主题文档放在哪：应用登记 THEME_DOCS = { read() → Promise<主题|null>, write(主题) }（宿主保存，清缓存也还在）；没登记时存在浏览器里。启动时先读回来（theme 阶段：最先，读完主题文档再读主题包） */
let THEME_DOCS = null, THEMES_HELD = null, THEMES_WRITE = Promise.resolve();
function pdlThemes() { return (THEME_DOCS ? THEMES_HELD && pdlClone(THEMES_HELD) : store.get('pdl-themes-v1', null)) || { active: PDL_SYS_THEMES[0]?.id ?? null, customs: [] }; }   /* 每次给一份副本（和读存储一样）：改了要 pdlThemesSave 才算数 */
function pdlThemesSave(t) {
  if (THEME_DEGRADED) { pdlThemeFallback(); return false; }
  if (THEME_DOCS) { const j = JSON.stringify(t); if (j === JSON.stringify(pdlThemes())) return; THEMES_HELD = JSON.parse(j); THEMES_GEN++; pdlThemesPut(t, j); }   /* 没变就不写宿主（启动时的整理多半什么都没改） */ else store.set('pdl-themes-v1', t);
}
/* 写宿主一次一个：前一份还没写完就排在它后面（后发的不会被先发的盖掉）；没有在写的就当场发出 */
let THEMES_GEN = 0, THEMES_BUSY = 0, THEMES_SEQ = 0;
let THEMES_REFRESH_PENDING = false, THEMES_READ = Promise.resolve(false), THEMES_SESSION = null, THEMES_RELEASE = null;
function pdlThemesPut(t, j) {
  const send = function (doc) { return Promise.resolve(THEME_DOCS.write(doc)).finally(function () { THEMES_BUSY--; }); };
  THEMES_WRITE = THEMES_BUSY++ ? THEMES_WRITE.catch(function () {}).then(function () { return send(JSON.parse(j)); }) : send(t);
  THEMES_WRITE.catch(function () {});   /* 写失败由宿主接口提示；这里只是不留未处理的 rejection（THEMES_WRITE 本身仍是失败状态，等它的人照样知道） */
}
/* 401 会让旧请求中止。只有宿主重新确认同一账号，才能用新会话重试。 */
function pdlThemeSessionRenewed(previous) {
  const now = THEME_PACKS?.readScope?.snapshot();
  return !!previous?.ownerUserId && previous !== now && previous.ownerUserId === now?.ownerUserId;
}
/* 续期本身也可能失败，下一次确认账号时不一定有 HTTP 恢复事件。只等第一次确认，换账号就丢弃。 */
function pdlWaitThemeOwner(ownerId, resume) {
  const scope = THEME_PACKS?.readScope;
  if (!ownerId || !scope || scope.snapshot().ownerUserId) return null;
  const release = scope.subscribe(function () {
    const owner = scope.snapshot().ownerUserId;
    if (!owner) return;
    release();
    if (owner === ownerId) resume();
  });
  return release;
}
/* 宿主上的主题文档变了（别的页面、成员在对话里改的）：等自己没写完的先写完，再读回来换上，不刷新页面；换了主题包才整页载入（pdlThemeSync） */
function pdlThemesRefresh(retryRenewal = true) {
  if (!THEME_DOCS) return Promise.resolve(false);
  if (THEME_DEGRADED) { THEMES_REFRESH_PENDING = true; return Promise.resolve(false); }   /* 启动读取得到的可能是通知前的文档，恢复后再读 */
  THEMES_RELEASE?.(); THEMES_RELEASE = null;
  THEMES_REFRESH_PENDING = false;
  const seq = ++THEMES_SEQ, gen = THEMES_GEN;   /* 发起时就记下本页的写入代数：等旧写入期间又排了新写入，读回来的只会是旧的 */
  /* 文档和目录属于同一次会话。API 客户端据此确认 HTTP 恢复，换会话后丢弃旧结果。 */
  const scope = THEME_PACKS?.readScope, sessionIdentity = scope?.snapshot();
  const renew = function (previous) {
    if (seq !== THEMES_SEQ || !retryRenewal) return false;
    if (pdlThemeSessionRenewed(previous)) return pdlThemesRefresh(false);
    THEMES_RELEASE = pdlWaitThemeOwner(previous?.ownerUserId, function () { void pdlThemesRefresh(false).catch(console.error); });
    return false;
  };
  /* 续期时账号会短暂为空。此时收到的新通知要等同一账号重新确认。 */
  if (scope && !sessionIdentity.ownerUserId) {
    const previous = THEMES_SESSION;
    /* 让宿主先登记这次续期，避免重入时再次发起认证。 */
    THEMES_READ = Promise.resolve().then(function () { return scope.ensure(); }).catch(function () {}).then(function () { return renew(previous); });
    return THEMES_READ;
  }
  THEMES_SESSION = sessionIdentity;
  const options = { notifyFailure: false, afterCurrentGet: true, sessionIdentity };
  const current = function () { return seq === THEMES_SEQ && (!scope || sessionIdentity === scope.snapshot()); };
  const failed = function () {
    if (current()) THEMES_REFRESH_PENDING = true;   /* 只重试最近一次刷新，旧请求的失败不影响新结果 */
    return false;
  };
  THEMES_READ = THEMES_WRITE.catch(function () {}).then(function () {
    if (!current() || gen !== THEMES_GEN) return null;   /* 等的时候有了更新的刷新或本页又存了：不读，交给下面丢弃或重读 */
    return THEME_DOCS.read(options);   /* 不复用在途的 GET：它可能是通知之前发出的，读到的是旧文档 */
  }).then(function (next) {
    if (!current()) return false;
    if (gen !== THEMES_GEN) return pdlThemesRefresh();   /* 读的时候本页又改了：等本页写完再读一次，免得旧文档盖掉刚改的 */
    if (THEME_DEGRADED || !next || JSON.stringify(next) === JSON.stringify(THEMES_HELD)) return false;
    /* 换到了本页包列表里没有的包（别的页面刚导入的）：先读一次包列表，不然认不出这个包、不会换包载入 */
    const want = pdlDesiredPack(next), stale = !!want && want !== PACK_BASE && !!THEME_PACKS && !PACK_LIST.some(function (p) { return p.id === want; });
    const catalog = stale ? THEME_PACKS.list(options) : Promise.resolve();
    return catalog.then(function (list) {
      if (!current()) return false;
      if (gen !== THEMES_GEN) return pdlThemesRefresh();
      if (stale) PACK_LIST = (list || []).filter(function (p) { return p.id !== PACK_BASE; });
      THEMES_HELD = pdlClone(next);
      pdlThemeSync(); render(true);
      return true;
    }, failed);
  }, failed).then(function (changed) {
    /* 即使只有目录请求中止，也要从文档重新读起。只补读一次，避免连续 401 循环。 */
    return changed || renew(sessionIdentity);
  });
  return THEMES_READ;
}
/* 恢复通知可能早于失败回调。等待当前读取落定，降级启动则由启动恢复流程统一补读。 */
function pdlThemesRecover() {
  const read = THEMES_READ;
  void read.then(function () {
    if (read === THEMES_READ && THEMES_REFRESH_PENDING && !THEME_DEGRADED) return pdlThemesRefresh();
  }).catch(console.error);
}
/* 主题包（spec 主题包）：所有主题都是主题包，一套加载规则。包在两处：内置的随代码发布（只读），导入的由后端解开、按主题 id 存成目录；后端两处一起列出（builtin 标出内置）。
   应用登记 THEME_PACKS = { list() → Promise<[{ id, name, version, contractVersion, builtin }]>,
   read(id) → Promise<包：pdl、uses 用到的组件包代码 components、文案 i18n、素材 assets（地址）>, install(文件) → Promise<{ id } | { custom: 自定义主题 }>,
   remove(id), export(id), exportCustom(自定义主题) }。主题存储只记当前主题和自定义主题（自定义主题的 theme 是它基于的包）。
   启动时先读内置的底包 default，当前主题是别的包再读它盖在上面（依次是它用到的组件包、文案、素材、pdl；同 id 盖过底包，缺的回落底包）；当前主题的包读不到就只用底包。
   底包在主题页里就是系统主题（它的几套配色），不另列一行。
   切换主题 = 存完后整页重新载入（pdlThemeGo） */
let THEME_PACKS = null, PACK_LIST = [], PACK_LOADED = null, THEME_DEGRADED = false;
const PACK_BASE = 'default';
const THEME_PREFERENCE_BUDGET_MS = 1500;
function pdlThemePacks() { return PACK_LIST.map(function (p) { return { id: 'pkg:' + p.id, name: p.name, src: p.version, skin: 'default', palette: themeDefault(), theme: p.id, builtin: !!p.builtin }; }); }
function pdlDesiredPack(t) {
  const custom = t.customs.find(function (c) { return c.id === t.active; });
  return custom ? custom.theme : typeof t.active === 'string' && t.active.startsWith('pkg:') ? t.active.slice(4) : null;
}
function pdlActivePack(t) {
  const id = pdlDesiredPack(t);
  return PACK_LIST.some(function (p) { return p.id === id; }) ? id : null;
}
const pdlPackApply = function (p, appendScript) {
  const add = function (tag, text) { const el = document.createElement(tag); el.textContent = text; document.head.appendChild(el); };
  Object.keys(p.components).forEach(function (u) { p.components[u].css.forEach(function (x) { add('style', x); }); p.components[u].js.forEach(appendScript || function (x) { add('script', x); }); });
  Object.keys(p.i18n).forEach(function (l) { defineI18n(l, p.i18n[l]); });
  Object.assign(ASSETS, p.assets);
  pdlThemeLoad(p.pdl, { id: p.id, name: p.name, version: p.version, contractVersion: p.contractVersion }); pdlBaseTake();
};
const pdlPackBoot = async function (appendScript) {
  const { list, read: readPackage, readDefault, readScope: scope } = THEME_PACKS;
  let timer, recoveredOwner, retryRecovery;
  const onHttpRecovery = function () {
    recoveredOwner = scope?.snapshot() ?? true;
    retryRecovery?.();
  };
  window.addEventListener('cat-cafe:api-http-recovered', onHttpRecovery);
  const deadline = new Promise(function (resolve) {
    timer = setTimeout(function () { resolve(null); }, THEME_PREFERENCE_BUDGET_MS);
  });
  const current = function (read) {
    return !read.controller.signal.aborted && (!scope || (!!read.identity.ownerUserId && read.identity === scope.snapshot()));
  };
  function retry(read, load, attempt = 0) {
    return load().catch(function (error) {
      const delay = [2000, 5000, 10000][attempt];
      const transient = error?.status >= 500 || ['TimeoutError', 'TypeError'].includes(error?.cause?.name ?? error?.name);
      if (!delay || !transient || !current(read)) throw error;
      const signal = read.controller.signal;
      return new Promise(function (resolve) {
        const finish = function () { clearTimeout(backoff); signal.removeEventListener('abort', finish); resolve(); };
        const backoff = setTimeout(finish, delay);
        signal.addEventListener('abort', finish, { once: true });
      }).then(function () {
        if (!current(read)) throw error;
        return retry(read, load, attempt + 1);
      });
    });
  }
  async function readChoice(read) {
    if (scope) {
      await scope.ensure();
      read.identity = scope.snapshot();
    }
    if (!current(read)) return null;
    const options = { signal: read.controller.signal, notifyFailure: false, sessionIdentity: read.identity };
    const choice = read.choice = { themes: null, catalog: [] };
    const preferences = THEME_DOCS ? retry(read, function () { return THEME_DOCS.read(options); }) : Promise.resolve(store.get('pdl-themes-v1', null));
    const releaseCatalogOwner = scope?.subscribe(function () {
      if (!current(read)) read.controller.abort();
    });
    void Promise.resolve().then(function () { return retry(read, function () { return list(options); }); }).then(function (packages) {
      if (read !== reading || !current(read)) return;
      choice.catalog = packages;
      publishCatalog(choice);
      if (typeof render === 'function') render(true);
      if (typeof START_BOOT !== 'undefined' && START_BOOT) pdlBaselinePublish();   /* 包列表晚于第一屏到：成员可选的只读主题跟着更新 */
    }, function () {}).finally(function () { releaseCatalogOwner?.(); });
    choice.themes = await preferences;
    if (!current(read)) return null;
    const id = choice.themes && pdlDesiredPack(choice.themes);
    if (!id) return choice;
    choice.id = id;
    if (id === PACK_BASE) { choice.missing = true; return choice; }
    return retry(read, function () { return readPackage(id, options); }).then(function (pack) {
      choice.pack = pack;
      return choice;
    }, function (error) {
      if (error?.status !== 404) return null;
      choice.missing = true;
      return choice;
    });
  }
  function startRead() {
    const read = { controller: new AbortController(), identity: scope?.snapshot(), failed: false };
    read.result = readChoice(read).catch(function () { return null; });
    return read;
  }
  function publishCatalog(choice) {
    PACK_LIST = (choice?.catalog ?? []).filter(function (p) { return p.id !== PACK_BASE && !(choice.missing && p.id === choice.id); });
    if (choice?.pack && !PACK_LIST.some(function (p) { return p.id === choice.id; })) {
      const { name, version, contractVersion, builtin } = choice.pack;
      PACK_LIST.push({ id: choice.id, name, version, contractVersion, builtin });
    }
  }
  function holdChoice(choice) {
    THEMES_HELD = choice?.themes ?? null;
    publishCatalog(choice);
  }
  function applyChoice(choice) {
    holdChoice(choice);
    THEMES_SESSION = scope?.snapshot();
    if (choice.pack) { pdlPackApply(choice.pack, appendScript); PACK_LOADED = choice.id; }
    THEME_DEGRADED = false;
    if (choice.missing && choice.themes.active === 'pkg:' + choice.id) {
      const themes = pdlThemes();
      themes.active = PDL_SYS_THEMES[0].id;
      pdlThemesSave(themes);
    }
  }
  let reading = startRead();
  const optional = Promise.race([reading.result, deadline]);
  let choice;
  try {
    await (readDefault ? readDefault() : readPackage(PACK_BASE)).then(function (pack) { pdlPackApply(pack, appendScript); });
    choice = await optional;
  } catch (error) {
    reading.controller.abort();
    window.removeEventListener('cat-cafe:api-http-recovered', onHttpRecovery);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  THEME_DEGRADED = !choice || !current(reading);
  if (THEME_DEGRADED) {
    if (current(reading)) holdChoice(reading.choice);
    // Keep the authenticated read alive after first paint and run only the selected package's startup hooks.
    onStart('boot', function () {
      retryRecovery = function () {
        if (!reading.failed || recoveredOwner !== (scope?.snapshot() ?? true) || (scope && !recoveredOwner.ownerUserId)) return;
        recoveredOwner = null;
        recover(startRead());
      };
      const ownerChanged = function () {
        const owner = scope.snapshot();
        if (owner === reading.identity) return;
        reading.controller.abort();
        if (THEMES_HELD || PACK_LIST.length) {
          holdChoice(null);
          void Promise.resolve().then(function () { render(true); }).catch(console.error);
        }
        if (owner.ownerUserId) recover(startRead());
      };
      const releaseOwner = scope?.subscribe(ownerChanged);
      function recover(read) {
        reading = read;
        void read.result.then(async function (late) {
          if (read !== reading || !current(read)) return;
          if (!late) { read.failed = true; holdChoice(read.choice); retryRecovery(); return; }
          window.removeEventListener('cat-cafe:api-http-recovered', onHttpRecovery);
          releaseOwner?.();
          const phases = Object.fromEntries(Object.entries(START).map(([phase, hooks]) => [phase, hooks.length]));
          applyChoice(late);
          const added = Object.fromEntries(Object.entries(START).map(([phase, hooks]) => [phase, hooks.slice(phases[phase])]));
          added.doc.unshift(function () { if (current(read)) pdlDocBoot(); });
          await pdlStart(added);
          if (current(read)) {
            render(true); pdlBaselinePublish();
            if (THEMES_REFRESH_PENDING) await pdlThemesRefresh();
          }
        }).catch(console.error);
      }
      recover(reading);
      if (scope) ownerChanged();
    });
    return;
  }
  window.removeEventListener('cat-cafe:api-http-recovered', onHttpRecovery);
  applyChoice(choice);
};
function pdlThemeFallback() { toast(tc('pdlStartup.themeFallback'), { label: tc('pdlStartup.reload'), act: 'pdlThemeReload' }); }
A.pdlThemeReload = function () { location.reload(); };
function pdlThemeGo(t) { if (pdlThemesSave(t) !== false) THEMES_WRITE.then(function () { location.reload(); }, function () {}); }   /* 没存上：不载入（载入会回到旧的选择），也不留未处理的 rejection */
function pdlThemeActive() { const t = pdlThemes(); return t.customs.find(function (c) { return c.id === t.active; }) || null; }
function pdlSysTheme(id) { return PDL_SYS_THEMES.concat(pdlPackThemes(), pdlThemePacks()).find(function (x) { return x.id === id; }) || null; }   /* 只读主题：系统主题 + 主题插件带来的主题 + 装好的主题包 */
/* 当前主题的名字（主题页、主题计算器标题都用它） */
function pdlRoName(d) { return d.name || tc('pdlDoc.sysName', d.n); }
function pdlThemeName() { const t = pdlThemes(), c = pdlThemeActive(); return c ? c.name : pdlRoName(pdlSysTheme(t.active) || PDL_SYS_THEMES[0]); }
/* 主题名字不重复：用户的主题（复制、导入、改名、存档）用给的名字，和列表里已有的重名就加序号（“简约经典 2”） */
function pdlUniqueName(t, name, self) {
  const taken = t.customs.filter(function (c) { return c.id !== self; }).map(function (c) { return c.name; }).concat(PDL_SYS_THEMES.concat(pdlPackThemes(), pdlThemePacks()).map(pdlRoName));
  let n = 2, v = name; while (taken.indexOf(v) >= 0) { v = name + ' ' + n; n += 1; } return v;
}
function pdlDocSave(doc) {   /* 写回当前的自定义主题（系统主题不可写，见 pdlDocEdit） */
  const t = pdlThemes(), c = t.customs.find(function (x) { return x.id === t.active; }); if (!c) return;
  c.full = doc.full; c.base = doc.base; pdlThemesSave(t);
}
function pdlArchive() { return store.get('pdl-archive-v1', []) || []; }
/* 启动：每个自定义主题的基线版本落后就升级；失败 → 那份文档存档（出现在 主题 › 入口布局 里，选中就重试），它原来是当前主题就退回系统主题 1。
   系统主题不用升级：它就是基线 */
function pdlDocBoot() {
  if (THEME_DEGRADED) { pdlThemeSync(); return; }
  const t = pdlThemes(), keep = [];
  t.customs.forEach(function (c) {
    if (!c.base || !c.full || c.full.place) { if (c.id === t.active) t.active = PDL_SYS_THEMES[0].id; return; }   /* 旧格式（按插槽存键列表）：作废 */
    if (pdlBaseSame(c.base)) { keep.push(c); return; }   /* 主题变了（换了版本，或者同一版里删了内置节点）才升级 */
    try {
      const up = pdlUpgrade(c);
      keep.push(Object.assign({}, c, { full: up.full, base: up.base }));
      if (c.id === t.active) S.pdlUpgrade = { from: c.base.v, dropped: up.dropped.length };
    } catch (e) {
      const arch = pdlArchive(); arch.push({ key: 'a' + Date.now() + c.id, name: c.name, full: c.full, base: c.base, error: String(e && e.message || e) });
      store.set('pdl-archive-v1', arch);
      if (c.id === t.active) { t.active = PDL_SYS_THEMES[0].id; S.pdlUpgradeFailed = { from: c.base.v }; }
    }
  });
  t.customs = keep; pdlThemesSave(t);
  pdlThemeSync();
}
/* 生效：当前主题是自定义主题时，它的文档按 id 覆盖主题声明的那几个根（tree.js pdlEffectiveSync）；系统主题就是基线 */
function pdlThemeSync() {
  const t = pdlThemes(), c = THEME_DEGRADED ? null : pdlThemeActive();
  const pack = pdlActivePack(t);
  if (!THEME_DEGRADED && pack !== PACK_LOADED) { THEMES_WRITE.catch(function () {}).then(function () { location.reload(); }); return; }   /* 换包：等本页的写入落定（失败也一样）再整页载入 */
  const previousTree = S.pdlDoc?.full?.layout?.tree;
  S.pdlDoc = c ? { full: c.full, base: c.base } : null;
  const ro = (THEME_DEGRADED ? null : pdlSysTheme(t.active)) || PDL_SYS_THEMES[0];
  S.pdlSkin = c ? (c.skin || 'default') : ro.skin;
  const pal = c ? (c.palette || themeDefault()) : ro.palette;   /* 配色跟着主题走（不再单独选） */
  if (S.tweaks.skin !== pal) { S.tweaks.skin = pal; if (!THEME_DEGRADED) store.set('tweaks', S.tweaks); }
  PDL_THEME_SYNC.forEach(function (f) { f(); });
  if (previousTree && typeof navRetireContainers === 'function') navRetireContainers(previousTree);
  /* 主题文档改了（背景、字号、布局……）：投影里留着的层跟着作废——露出来的时候按新的一版重画，
     不然被盖住的对话主窗口还留着旧背景 */
  if (typeof navStale === 'function') navStale();
}
function pdlBaseNew() { return { v: PDL_BASE_VERSION, slots: {}, views: {} }; }
/* 编辑：界面上的每次调整都改当前自定义主题的文档（fn(full)），第一次改到的根在基线快照里记下原样。
   当前是系统主题：先复制出一个自定义主题，改动落在它上面，并给一条可撤销的提示 */
function pdlDocEdit(fn) {
  const t = pdlThemes();
  let c = t.customs.find(function (x) { return x.id === t.active; });
  /* 一份自定义主题一直被改下去；只有当前主题是只读主题（系统主题）时改它才复制出新的一份，或者用户明确“复制为新主题” */
  if (!c) {
    const from = t.active, ro = pdlSysTheme(from) || PDL_SYS_THEMES[0];
    c = { id: 'c' + Date.now(), name: pdlUniqueName(t, pdlRoName(ro)), skin: ro.skin, palette: ro.palette, theme: ro.theme, full: {}, base: pdlBaseNew(), from: from };
    t.customs.push(c); t.active = c.id;
    S.pdlCopied = { id: c.id, from: from, name: c.name };
  }
  const full = pdlClone(c.full);
  fn(full);
  pdlBaseFill(full, c.base);
  c.full = full; pdlThemesSave(t); pdlThemeSync();
  if (S.pdlCopied && S.pdlCopied.id === c.id && !S.pdlCopied.told) { S.pdlCopied.told = true; const cid = c.id; undoShow({ text: tc('pdlDoc.copiedTheme', c.name), undo: function () { pdlThemeUndoCopy(cid); } }); }   /* 第一次修改系统主题时自动复制：能撤回 */
}
/* 撤销自动复制：删掉这份副本，回到原来的系统主题 */
function pdlThemeUndoCopy(id) {
  const t = pdlThemes(), c = t.customs.find(function (x) { return x.id === id; }); if (!c) return;
  t.customs = t.customs.filter(function (x) { return x.id !== id; }); t.active = c.from || PDL_SYS_THEMES[0].id; pdlThemesSave(t); S.pdlCopied = null; pdlThemeSync(); render(true);
}
A.pdlThemeUse = function (d) { const t = pdlThemes(); if (t.active === d.id) return; t.active = d.id; pdlThemeGo(t); };
A.pdlThemeDup = function (d) {   /* 复制为新主题（系统主题也能复制） */
  const t = pdlThemes(), src = t.customs.find(function (x) { return x.id === d.id; }), sys = pdlSysTheme(d.id);
  const c = { id: 'c' + Date.now(), name: pdlUniqueName(t, src ? src.name : pdlRoName(sys || PDL_SYS_THEMES[0])), skin: src ? src.skin : sys ? sys.skin : 'default', palette: src ? src.palette : sys ? sys.palette : themeDefault(), theme: (src || sys || {}).theme, full: src ? pdlClone(src.full) : {}, base: src ? pdlClone(src.base) : pdlBaseNew() };
  t.customs.push(c); t.active = c.id; pdlThemesSave(t); pdlThemeSync(); render(true);
};
/* 自定义主题：改名（只有自定义主题能改名）、删除（能撤回：回到列表里原来的位置，正在用的话再用回它） */
ENT.theme = {
  coll: function () { return pdlThemes().customs; }, title: function () { return tc('common.rename'); },
  rename: function (c, v) { const t = pdlThemes(), x = t.customs.find(function (y) { return y.id === c.id; }); if (x) { x.name = pdlUniqueName(t, v, x.id); pdlThemesSave(t); } },
  undo: true, undoText: function (op, c) { return tc('pdlDoc.themeDropped', c.name); },
  remove: function (c) {
    const t = pdlThemes(), i = t.customs.findIndex(function (x) { return x.id === c.id; }), was = t.active;
    t.customs.splice(i, 1); if (t.active === c.id) { t.active = PDL_SYS_THEMES[0].id; pdlThemeGo(t); return function () {}; } pdlThemesSave(t); pdlThemeSync();
    return function () { const t2 = pdlThemes(); t2.customs.splice(Math.min(i, t2.customs.length), 0, c); t2.active = was; pdlThemesSave(t2); pdlThemeSync(); };
  }
};
ENT.themePack = {   /* 卸载主题包（后端删它的目录）：正在用它就回到系统主题 1 */
  coll: function () { return PACK_LIST; },
  remove: function (p) {
    return THEME_PACKS.remove(p.id).then(function () {
      const t = pdlThemes(), on = pdlActivePack(t) === p.id;
      PACK_LIST = PACK_LIST.filter(function (x) { return x.id !== p.id; });
      if (on) { t.active = PDL_SYS_THEMES[0].id; pdlThemeGo(t); } else { render(true); pdlBaselinePublish(); }
    });
  }
};
/* ───────── 导入 / 导出─────────
   自定义主题的 theme.yaml：身份字段（id、name、version、contractVersion；extends 是它基于的主题）+ pdl 段
   （palette、skin、doc（完整的主题文档：摆放 / 结构、配色的值、背景、样式）、base（基线快照，升级用））。用户背景和个人照片不属于主题 */
/* 用户对插件节点的调整（摆放、顺序、隐藏）按 plugin:<插件>/<节点> 记，读的时候插件在才生效；导出的主题包不带它们 */
function pdlDropPluginRefs(doc) {
  const strip = function (x) {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (let i = x.length - 1; i >= 0; i--) { if (x[i] && /^plugin:/.test(x[i].ref || '')) x.splice(i, 1); else strip(x[i]); } return; }
    Object.keys(x).forEach(function (k) { strip(x[k]); });
  };
  strip(doc);
}
function pdlThemePack(id) {
  const t = pdlThemes(), c = t.customs.find(function (x) { return x.id === id; }), ro = c ? null : pdlSysTheme(id) || PDL_SYS_THEMES[0];
  const doc = c ? pdlClone(c.full) : {};
  pdlDropPluginRefs(doc);
  return { id: c ? c.id : ro.id, name: c ? c.name : pdlRoName(ro), version: '1', contractVersion: PDL_THEME.contractVersion, extends: (c || ro).theme || PDL_THEME.id,
    pdl: { palette: c ? c.palette : ro.palette, skin: c ? c.skin : ro.skin, doc: doc, base: c ? pdlClone(c.base) : pdlBaseNew() } };
}
/* 导出（文件落到下载文件夹，保留提示；最近一次记在 S.lastExport）：装好的主题包由后端把目录打回 zip；系统主题、自定义主题导出成自定义主题的 zip */
A.pdlThemeExport = function (d) {
  const ro = pdlSysTheme(d.id);
  if (ro && ro.theme) return Promise.resolve(THEME_PACKS.export(ro.theme)).then(function (name) { toast(tc('pdlDoc.exported', name)); });
  const pack = pdlThemePack(d.id); S.lastExport = { pack: pack };
  return Promise.resolve(THEME_PACKS.exportCustom(pack)).then(function (name) { S.lastExport.name = name; toast(tc('pdlDoc.exported', name)); });
};
/* 导入（一个入口）：zip 交给后端。主题包：后端存好，列表多一行（正在用的包换了新版就重新载入）；自定义主题（pdl.doc：文档 + 基线快照，extends 是它基于的包）：
   后端解开交回，校验后加成一份自定义主题。校验不过：对话框留着，显示错误 */
function pdlThemePackWhy(o) {
  const x = o && typeof o === 'object' && o.pdl;
  if (!x || typeof x !== 'object' || typeof x.doc !== 'object' || x.doc.place || !x.base || typeof x.base !== 'object' || !x.palette) return tc('pdlDoc.importIncomplete');
  const big = pdlLimitWhy(x.doc); if (big) return tc('pdlDoc.importTooLarge.' + big);   /* 上限只在这里校验一次 */
  return '';
}
function pdlThemeAdd(o) {
  const t = pdlThemes();
  const base = PACK_LIST.some(function (p) { return p.id === o.extends; }) ? o.extends : undefined;
  const c = { id: 'c' + Date.now(), name: pdlUniqueName(t, o.name ? String(o.name) : pdlRoName(PDL_SYS_THEMES[0])), skin: o.pdl.skin || 'default', palette: o.pdl.palette, theme: base, full: pdlClone(o.pdl.doc), base: pdlClone(o.pdl.base) };
  t.customs.push(c); pdlThemesSave(t); return c;
}
A.pdlThemeImport = function () {
  dialog({ title: tc('pdlDoc.importTitle'), fields: [{ id: 'theme-file', label: tc('pdlDoc.importFile'), file: { accept: '.zip' } }], ok: tc('common.import'), on: function () {
    const el = document.getElementById('theme-file'), f = el && el.files && el.files[0];
    if (!f) return Promise.resolve({ error: tc('pdlDoc.importNoFile') });
    return THEME_PACKS.install(f).then(function (r) {
      if (r.custom) { const why = pdlThemePackWhy(r.custom); if (why) return { error: why }; pdlThemeAdd(r.custom); return; }
      return THEME_PACKS.list().then(function (list) { PACK_LIST = list; if (PACK_LOADED === r.id) location.reload(); else { render(true); pdlBaselinePublish(); } });
    }, function () { return { error: tc('pdlDoc.importBad') }; });
  } });
};
/* 恢复默认 = 切回系统主题 1（自定义主题留在列表里） */
function pdlDocReset() { const t = pdlThemes(); if (t.active === PDL_SYS_THEMES[0].id) return; t.active = PDL_SYS_THEMES[0].id; pdlThemeGo(t); }
onStart('doc', pdlDocBoot);

/* 存档的布局：选中就用当前基线重新合并一次；成功就成为当前布局，仍失败就留在列表里并标出原因 */
A.pdlArchiveApply = function (d) {
  if (THEME_DEGRADED) return pdlThemeFallback();
  const arch = pdlArchive(), i = arch.findIndex(function (a) { return a.key === d.k; }); if (i < 0) return;
  try {
    const up = pdlUpgrade(arch[i]);
    const t = pdlThemes(), c = { id: 'c' + Date.now(), name: pdlUniqueName(t, arch[i].name || pdlRoName(PDL_SYS_THEMES[0])), skin: 'default', full: up.full, base: up.base };
    t.customs.push(c); t.active = c.id; pdlThemesSave(t); pdlThemeSync();
    arch.splice(i, 1); store.set('pdl-archive-v1', arch); S.pdlUpgradeFailed = null;
  } catch (e) { arch[i].error = String(e && e.message || e); arch[i].tried = true; store.set('pdl-archive-v1', arch); }   /* 合并成功：这一行消失、布局已变；仍失败：原因写在这一行上 */
  render(true);
};
ENT.archive = { coll: function () { return pdlArchive(); }, get: function (k) { return pdlArchive().find(function (a) { return a.key === k; }); }, remove: function (x) { store.set('pdl-archive-v1', pdlArchive().filter(function (a) { return a.key !== x.key; })); } };
/* 升级结果的提示（不打断操作）：主题文档升级完（doc 阶段，可能等异步读）之后、画第一屏时说一次 */
onStart('boot', function () {
  if (THEME_DEGRADED) pdlThemeFallback();
  else if (S.pdlUpgradeFailed) toast(tc('pdlDoc.upgradeFailed'), { label: tc('pdlDoc.upgradeFailedGo'), act: 'open', data: argAttrs({ page: 'appearance' }) });
  else if (S.pdlUpgrade && S.pdlUpgrade.dropped) toast(tc('pdlDoc.upgraded', S.pdlUpgrade.dropped));
});
/* 发布这页正在用的结构（主题包的原件：已本地化、片段已展开、含内置插入、不含插件插入的节点）：成员在对话里改主题时，宿主照它算布局、校验能不能放，
   和这里编辑主题时 pdlBaseFill / pdlDropWhy 看到的一样。没登记 baseline 的宿主不发；同一份只发一次 */
function pdlBaselineSnapshot() {
  const slots = {};
  Object.keys(PDL_BASE.slots || {}).forEach(function (rid) { slots[rid] = pdlRootNow('slots', rid); });
  return {
    v: PDL_BASE_VERSION, pack: PACK_LOADED || PACK_BASE, tree: pdlClone(PDL_LAYOUT.tree), slots: slots,
    tabs: Object.keys(REGION_TABS), popups: Object.keys(PDL_VIEWS).filter(function (id) { return !!PDL_VIEWS[id].popup; }),
    readOnly: PDL_SYS_THEMES.concat(pdlPackThemes(), pdlThemePacks()).map(function (t) { return { id: t.id, name: pdlRoName(t), skin: t.skin, palette: t.palette, theme: t.theme }; }),
  };
}
/* 一份一份地发（上一份落定再发下一份）：旧的一份不会晚于新的一份写到宿主；排队期间又有更新的，旧的就不发了 */
let BASELINE_SENT = null, BASELINE_WRITE = Promise.resolve();
function pdlBaselinePublish(retryRenewal = true) {
  if (!THEME_DOCS || !THEME_DOCS.baseline || THEME_DEGRADED || !PDL_LAYOUT.tree) return;
  const b = pdlBaselineSnapshot(), json = JSON.stringify(b);
  const scope = THEME_PACKS?.readScope;
  const owner = scope?.snapshot().ownerUserId || THEMES_SESSION?.ownerUserId;
  if (BASELINE_SENT?.json === json && BASELINE_SENT.owner === owner && !BASELINE_SENT.failed) return;
  BASELINE_SENT?.release?.();
  const publication = BASELINE_SENT = { json, owner, failed: false };
  function waitForOwner(retry) {
    publication.failed = true;
    publication.release = pdlWaitThemeOwner(owner, function () { pdlBaselinePublish(retry); });
  }
  BASELINE_WRITE = BASELINE_WRITE.then(async function () {
    if (BASELINE_SENT !== publication) return;
    const sessionIdentity = scope?.snapshot();
    if (owner && owner !== sessionIdentity?.ownerUserId) return waitForOwner(retryRenewal);
    try {
      await THEME_DOCS.baseline(b);
    } catch (error) {
      if (BASELINE_SENT !== publication || !retryRenewal) throw error;
      if (!pdlThemeSessionRenewed(sessionIdentity)) return waitForOwner(false);
      await THEME_DOCS.baseline(b);
    }
  }).catch(function () {
    publication.failed = true;
  });
}
/* 恢复通知可能先于请求失败到达。等在途发布落定，再按当前语言和主题重取快照。 */
function pdlBaselineRecover() {
  void BASELINE_WRITE.then(function () {
    if (BASELINE_SENT && !BASELINE_SENT.failed) return;
    if (!BASELINE_SENT?.owner || BASELINE_SENT.owner === THEME_PACKS?.readScope?.snapshot().ownerUserId) pdlBaselinePublish();
  });
}
onStart('boot', function () { setTimeout(pdlBaselinePublish, 0); });
