/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 消息流：按单元逐步画出、刻度与刻度的键盘 */
'use strict';
/* 消息导航的键盘（组件库）：焦点在一格刻度上时，上下、Home / End、翻页在刻度之间移动焦点（同一个 keyStep） */
KEY_FNS.push(function (e) {
  const t = e.target; if (!t || !t.classList || !t.classList.contains('cafe-tick')) return false;
  const ticks = Array.from(document.querySelectorAll('button.cafe-tick')), k = keyStep(e, ticks.indexOf(t), ticks.length, { page: true });
  if (k == null) return false; e.preventDefault(); ticks[k].focus(); return true;
});
/* 消息导航的当前位置（组件库）：消息在消息流的视口里时，导航里对应的那一格带 data-vis（高亮）。由视口观察驱动，不在滚动事件里逐帧量；
   观察器跟着消息流走：消息流、消息、刻度进了文档时由引擎的进树通知（treeMatch）接上。只改刻度上的一个属性，不重画 */
const TICK_VIS = new Set(), TICK_IO = { io: null, root: null, inter: new Set() };
function tickVisMark(mid) {
  const on = Array.from(TICK_IO.inter).some(function (m) { return m.isConnected && m.dataset.mid === mid; });
  if (TICK_VIS.has(mid) === on) return;
  if (on) TICK_VIS.add(mid); else TICK_VIS.delete(mid);
  document.querySelectorAll('.cafe-tick[data-mid="' + CSS.escape(mid) + '"]').forEach(function (t) { t.toggleAttribute('data-vis', on); });
}
function tickVisRoot(s) {
  if (!s || TICK_IO.root === s) return;
  if (TICK_IO.io) TICK_IO.io.disconnect();
  TICK_IO.root = s; TICK_IO.inter.clear(); TICK_VIS.forEach(tickVisMark);
  TICK_IO.io = new IntersectionObserver(function (es) {
    const mids = {};
    es.forEach(function (e) { if (e.isIntersecting && e.target.isConnected) TICK_IO.inter.add(e.target); else TICK_IO.inter.delete(e.target); mids[e.target.dataset.mid] = 1; });
    Object.keys(mids).forEach(tickVisMark);
  }, { root: s });
  s.querySelectorAll('[data-stream] > .cafe-m[data-mid]').forEach(function (m) { TICK_IO.io.observe(m); });
}
/* 重画之后按记下的可见消息重新标刻度：可见性只改这一个属性、不写进 HTML——写进去的话，切一个工作台标签让消息流变窄一格，
   视口里的消息就换了，下一次画出来的刻度 HTML 和上一次不同，整块主区跟着重画，滚一下就冒滚动条 */
PAINT_SYNC.push(function () { document.querySelectorAll('.cafe-tick[data-mid]').forEach(function (t) { t.toggleAttribute('data-vis', TICK_VIS.has(t.dataset.mid)); }); });
treeMatch('#stream', tickVisRoot);
treeMatch('#stream [data-stream] > .cafe-m[data-mid]', function (m) { const s = m.closest('#stream'); if (s !== TICK_IO.root) tickVisRoot(s); else TICK_IO.io.observe(m); });
/* 视图引擎经组件库画的入口（PV_DRAW，见 engine/pdl-view.js） */
/* 按身份管自己孩子的列表（组件库通用：消息流、消息导航……；块的根带 data-own="类型"）——每一项是一个单元：按键记下它上次的数据对象、
   读到的页面级的值和界面状态、画出来的 HTML。数据没变由应用决定：没变的一项交来的还是上次那个对象（只比引用，不比内容）；
   主题的 item 映射在单元里面做（PV.units 登记的块），只有要重画的那一项才映射。带变化来源的重画里，这三样都没变的单元只交一个壳（keptStub）；
   DOM 上由 unitsOwn 按键对齐：没变的节点留在原位、变了的换掉、新的插进去、没了的拿掉 */
const UNITS = {};
/* 长列表一下子多出很多新的单元：先画最新的几个，前面的先留着通用的读取中。交互期间的延后策略用更小的首批，并限制后续每批大小。
   补的那一下只重画这个列表（它读过 UNITS_HELD 里自己那一项），补上来的不算新到达。跳到一条还没画的消息时先全画上。 */
const UNITS_FIRST = 12, UNITS_DEFERRED_FIRST = 6, UNITS_FILL_DEADLINE_MS = 100, UNITS_HELD = pdlTrack({}, 'UNITS');   /* 还没补上的：界面状态（读过它的列表在补上一批时重画） */
let UNITS_FILLING = false;
function unitsHeld(id, keys, was) {
  const held = UNITS_HELD[id];
  if (held) {   /* 只留开头那一段、而且后面还有画出来的：别的情况（同一个列表换了一组项）就全画 */
    held.keys.forEach(function (k) { if (keys.indexOf(k) < 0) held.keys.delete(k); });
    let lead = 0; while (lead < keys.length && held.keys.has(keys[lead])) lead++;
    if (held.keys.size && lead === held.keys.size && lead < keys.length) return held.keys;
    delete UNITS_HELD[id];
  }
  if (UNITS_FILLING) return null;   /* 补画（含全画上）的这一下不再留 */
  let lead = 0; while (lead < keys.length && !was[keys[lead]]) lead++;
  const deferred = ENGINE_PARTS.deferUnitsFill?.(id), first = deferred ? UNITS_DEFERRED_FIRST : UNITS_FIRST;
  const n = Math.min(lead, keys.length - first); if (n <= first) return null;
  UNITS_HELD[id] = { keys: new Set(keys.slice(0, n)), batch: first };
  settleHold(new Promise(function (done) { unitsFill(id, done, deferred); }));
  return UNITS_HELD[id].keys;
}
function unitsFill(id, done, deferred) {
  const owner = UNITS_HELD[id];
  const advance = function () {
    const held = UNITS_HELD[id]; if (!held || held !== owner) { done(); return; }
    const keys = Array.from(held.keys); held.batch = deferred ? UNITS_FIRST : held.batch * 2;
    keys.slice(Math.max(0, keys.length - held.batch)).forEach(function (k) { held.keys.delete(k); });   /* 先补挨着已画部分的那些 */
    if (!held.keys.size) delete UNITS_HELD[id]; else held.left = held.keys.size;   /* 还剩几个：读过它的列表重画 */
    UNITS_FILLING = true; try { render(true); } finally { UNITS_FILLING = false; }
    if (UNITS_HELD[id]) unitsFill(id, done, deferred); else done();
  };
  /* 让切换后的每批旧消息都给绘制和交互让路，后台任务排不到时仍会继续装载。 */
  requestAnimationFrame(function () {
    if (!deferred) { advance(); return; }
    if (!window.scheduler?.postTask) { setTimeout(advance, 0); return; }
    const run = function () {
      if (deadline === null) return;
      clearTimeout(deadline); deadline = null;
      advance();
    };
    let deadline = setTimeout(run, UNITS_FILL_DEADLINE_MS);
    void window.scheduler.postTask(run, { priority: 'background' });
  });
}
ENGINE_PARTS.unitsAll = function () {
  const ids = Object.keys(UNITS_HELD); if (!ids.length) return false;
  ids.forEach(function (id) { delete UNITS_HELD[id]; });
  UNITS_FILLING = true; try { render(true); } finally { UNITS_FILLING = false; }
  return true;
};
/* 注释标记单元的节点范围，不增加盒子；同一键序列里的连续留用单元只交一个壳。
   完整交回时才拼这一段的内容，引用的是这次留用的记录，不查后来换过的单元表。 */
const UNIT_MARK = 'unit:', UNIT_LIST = 'units:';
function unitMark(key) { return '<!--' + UNIT_MARK + key + '-->'; }
function unitBody(u) { return keptExpand(u.html, u.stubs); }
function unitsHtml(id, items, keyOf, draw, root, opts) {
  const prev = UNITS[id], was = prev ? prev.items : {}, now = {}, rootNow = {}, counts = new Map();
  const raw = items.map(function (it) { return String(keyOf(it)); });
  raw.forEach(function (k) { counts.set(k, (counts.get(k) || 0) + 1); });
  const keys = raw.map(function (k, i) { return encodeURIComponent(JSON.stringify(counts.get(k) > 1 ? [k, i] : [k])); });
  const rootSame = function (r) { if (!(r[0] in rootNow)) rootNow[r[0]] = JSON.stringify(root[r[0]]); return rootNow[r[0]] === r[1]; };
  const held = !opts || opts.placeholder !== false ? unitsHeld(id, keys, was) : null;
  let heldAt = false;
  const visible = keys.filter(function (k) { if (!held || !held.has(k)) return true; if (heldAt) return false; heldAt = true; return true; });
  const same = prev && prev.keys.length === visible.length && prev.keys.every(function (k, i) { return k === visible[i]; });
  const version = prev ? prev.version + (same ? 0 : 1) : 0, group = same && !held && !UNITS_FILLING;
  const out = ['<!--' + UNIT_LIST + encodeURIComponent(id) + '-->'];
  let run = []; heldAt = false;
  const flush = function () {
    if (!run.length) return;
    const kept = run; run = [];
    const key = UNIT_LIST + JSON.stringify([id, version, kept[0][0], kept[kept.length - 1][0]]);
    out.push(unitMark(kept[0][0]) + keptStub(key, '<template>', null, function () {
      return kept.map(function (x, i) { return (i ? unitMark(x[0]) : '') + unitBody(x[1]); }).join('');
    }));
    KEPT_HTML[key].keys = kept.map(function (x) { return x[0]; });   /* 键序列跟着这一份壳快照，不把绘制轮次写进正文 */
  };
  const retain = function (key, u) { if (group) run.push([key, u]); else out.push(unitMark(key) + keptStub('unit:' + id + '|' + key, '<template>', u.stubs, u.html)); };
  items.forEach(function (it, i) {
    const key = keys[i], u = was[key];
    if (held && held.has(key)) { flush(); if (!heldAt) out.push(unitMark(key) + '<div class="units-held" data-units-held>' + loadingDots() + '</div>'); heldAt = true; return; }
    if (u && RENDER_CHANGED && u.gen === RENDER_GEN && (u.item === it || u.json === JSON.stringify(it)) && !readsHit(u.reads, RENDER_CHANGED) && u.rootReads.every(rootSame)) {
      readsReplay(u.reads, true); now[key] = u;
      retain(key, u);
      return;
    }
    const reads = new Set(), rootReads = [], seen = {}, at = new Proxy(root, { get: function (t, k) { if (typeof k === 'string' && !seen[k]) { seen[k] = 1; rootReads.push([k, JSON.stringify(t[k])]); } return t[k]; } });
    const pass = { drawn: new Set(), kept: new Set(), stubs: {} };
    READ_SCOPES.push(reads); CT_PASS.push(pass);
    let html; try { html = draw(it, at); } finally { CT_PASS.pop(); READ_SCOPES.pop(); }
    reads.forEach(function (r) { for (let j = 0; j < READ_SCOPES.length; j++) READ_SCOPES[j].add(r); });
    now[key] = { item: it, json: JSON.stringify(it), gen: RENDER_GEN, reads: reads, rootReads: rootReads, html: html, stubs: pass.stubs };
    /* 重算只改变了读取、输出没变：多根和空单元也整段留用。壳必须仍指向同一份内容。 */
    const refs = Object.keys(pass.stubs);
    if (u && RENDER_CHANGED && tickless(html) === tickless(u.html) && refs.length === Object.keys(u.stubs).length && refs.every(function (k) { return pass.stubs[k] === u.stubs[k]; })) { retain(key, now[key]); return; }
    flush();
    out.push(unitMark(key) + html);
  });
  flush(); UNITS[id] = { items: now, keys: visible, version: version };
  return out.join('');
}
function unitsItem(b, it, root) { return b.item ? Object.assign({}, it, pvDeep(b.item, root, it)) : it; }
/* 索引属于这个列表节点：键指向注释范围，进出树不会丢掉多根或空单元的身份。
   键序列没变时只补变了的范围；增删、换序时再按完整序列摆放。 */
function unitsOwn(nodeKey, hook) {
  const indices = new WeakMap();
  const index = function (live) {
    const ranges = new Map(), roots = new Map(), pending = new Set(), groups = groupsOf(live, UNIT_MARK);
    let header = live.firstChild; while (header && !(header.nodeType === 8 && header.data.indexOf(UNIT_LIST) === 0)) header = header.nextSibling;
    groups.forEach(function (g, i) {
      const r = { start: g.mark, end: groups[i + 1] ? groups[i + 1].mark : null, roots: [] };
      g.nodes.forEach(function (n) { const k = nodeKey(n); if (k) { roots.set(k, n); r.roots.push(k); } });
      if (g.nodes.some(function (n) { return n.nodeType === 1 && n.classList.contains('arrive'); })) pending.add(g.key);
      ranges.set(g.key, r);
    });
    return { header: header, ranges: ranges, keys: Array.from(ranges.keys()), roots: roots, pending: pending };
  };
  return function (live, next) {
    let at = indices.get(live); if (!at) { at = index(live); indices.set(live, at); }
    let header = next.firstChild; while (header && !(header.nodeType === 8 && header.data.indexOf(UNIT_LIST) === 0)) header = header.nextSibling;
    let groups = groupsOf(next, UNIT_MARK);
    const keys = [], old = at.roots;
    groups.forEach(function (g) {
      const n = g.nodes[0];
      if (g.nodes.length === 1 && n.nodeType === 1 && n.dataset.kept && n.dataset.kept.indexOf(UNIT_LIST) === 0) keys.push.apply(keys, KEPT_HTML[n.dataset.kept].keys);
      else keys.push(g.key);
    });
    const fast = at.header.data === header.data && keys.length === at.keys.length && at.keys.every(function (k, i) { return k === keys[i]; });
    /* 列表前面独立的内容（如更早的入口）仍按普通孩子对齐，不属于单元范围。 */
    const before = []; for (let n = live.firstChild; n !== at.header; n = n.nextSibling) before.push(n);
    let bi = 0;
    for (let n = next.firstChild; n !== header;) { const after = n.nextSibling, o = before[bi++], use = kidPatch(o, n); if (use !== o) { live.insertBefore(use, o || at.header); if (o) o.remove(); } n = after; }
    before.slice(bi).forEach(function (n) { n.remove(); });
    if (!fast) Array.prototype.slice.call(next.children).forEach(function (n) {
      if (!n.dataset.kept || n.dataset.kept.indexOf(UNIT_LIST) !== 0) return;
      const t = document.createElement('template'), ref = KEPT_HTML[n.dataset.kept]; t.innerHTML = keptExpand(ref.html, ref.stubs); n.replaceWith(t.content);
    });
    if (!fast) groups = groupsOf(next, UNIT_MARK);
    const changes = [], gone = new Set(), nextRoots = [];
    groups.forEach(function (g) {
      const r = at.ranges.get(g.key), kept = g.nodes.length === 1 && g.nodes[0].nodeType === 1 && g.nodes[0].hasAttribute('data-kept');
      if (kept && fast) return;   /* 这一整段都还在原位，连节点表也不用展开 */
      if (kept && r) return;
      if (kept) {
        const t = document.createElement('template'), ref = KEPT_HTML[g.nodes[0].dataset.kept];
        t.innerHTML = keptExpand(ref.html, ref.stubs); g.nodes = Array.prototype.slice.call(t.content.childNodes);
      }
      if (r) r.roots.forEach(function (k) { gone.add(k); });
      g.nodes.forEach(function (n) { if (n.nodeType === 1) nextRoots.push(n); });
      changes.push(g);
    });
    const changed = new Set(changes), logical = fast ? Array.from(old).filter(function (x) { return !gone.has(x[0]); }).map(function (x) { return x[1]; }).concat(nextRoots) : [];
    if (!fast) groups.forEach(function (g) {
      const r = at.ranges.get(g.key);
      if (!changed.has(g)) spanNodes(r).forEach(function (n) { if (n.nodeType === 1) logical.push(n); });
      else g.nodes.forEach(function (n) { if (n.nodeType === 1) logical.push(n); });
    });
    const ctx = hook ? hook.start(live, logical, old) : null;
    changes.forEach(function (g) {
      const r = at.ranges.get(g.key), ns = r ? spanNodes(r) : [];
      g.version = ns.length === 1 && g.nodes.length === 1 && ns[0].nodeType === 1 && g.nodes[0].nodeType === 1 ? streamVer(g.nodes[0]) : null;
      g.same = g.version !== null && NODE_HTML.get(ns[0]) === g.version;
    });
    /* 内容真正推进后才撤掉上次的到达状态；只重算、交回同一份内容的补丁不缩短到达动效。 */
    if (!fast || changes.some(function (g) { return !g.same; })) {
      if (hook) at.pending.forEach(function (k) { const r = at.ranges.get(k); if (r) spanNodes(r).forEach(function (n) { if (n.nodeType === 1) hook.kept(n); }); });
      at.pending.clear();
    }
    changes.forEach(function (g) {
      if (g.same) return;
      const r = at.ranges.get(g.key), nodes = r ? spanNodes(r) : [];
      if (g.version !== null && patchEl(nodes[0], g.nodes[0])) {
        NODE_HTML.set(nodes[0], g.version); if (hook) hook.kept(nodes[0]);
      } else if (r) {
        const t = document.createElement('template'); g.nodes.forEach(function (n) { t.content.appendChild(n); });
        patchKids(live, t.content, r);
        spanNodes(r).forEach(function (n) { if (n.nodeType !== 1) return; if (nodes.indexOf(n) >= 0) { if (hook) hook.kept(n); } else { NODE_HTML.set(n, streamVer(n)); if (hook) hook.added(n, old.get(nodeKey(n)), ctx); } });
      } else g.nodes.forEach(function (n) { if (n.nodeType === 1) { NODE_HTML.set(n, streamVer(n)); if (hook) hook.added(n, old.get(nodeKey(n)), ctx); } });
      at.pending.add(g.key);
      if (r) {
        r.roots.forEach(function (k) { old.delete(k); }); r.roots = [];
        spanNodes(r).forEach(function (n) { const k = nodeKey(n); if (k) { old.set(k, n); r.roots.push(k); } });
      }
    });
    if (!fast) {
      const plan = []; for (let n = live.firstChild; n !== at.header; n = n.nextSibling) plan.push(n); plan.push(at.header); at.header.data = header.data;
      groups.forEach(function (g) { const r = at.ranges.get(g.key); plan.push.apply(plan, r ? [r.start].concat(spanNodes(r)) : [g.mark].concat(g.nodes)); });
      placeKids(live, plan);
      indices.delete(live);   /* keptFill / reuseApply 可能换根，下次从实际范围重新建索引 */
    }
  };
}
/* 消息流：单元的键——正在回复的占位按它的回合（data-run），其余按消息 id；新出现的消息有到达动效（这条流画之前就有、至少一条消息还在才算；正式消息接替占位不再到达） */
function streamUnitKey(it) { return it.kind === 'typing' ? 'typing:' + it.mid : String(it.mid); }
function streamNodeKey(n) { return n.nodeType === 1 ? (n.dataset.run ? 'typing:' + n.dataset.run : n.dataset.mid || n.dataset.k || null) : null; }
OWN.stream = unitsOwn(streamNodeKey, {
  start: function (live, next, old) {
    return { hadTyping: old.has('typing') || Array.from(old.values()).some(function (c) { return c.dataset.mid === 'typing'; }),
      had: next.some(function (n) { const k = streamNodeKey(n); return n.dataset.mid && k && k.indexOf('typing:') !== 0 && old.has(k); }) };
  },
  kept: function (o) { if (o.classList.contains('arrive')) o.classList.remove('arrive'); },   /* 没有到达动效的单元不碰（remove 即使没有这个类也会回写 class） */
  added: function (n, o, c) { if (!o && c.had && !UNITS_FILLING && (n.dataset.mid === 'typing' || !c.hadTyping)) n.classList.add('arrive'); }
});
/* 消息导航：一格一个单元，按消息 id */
OWN.ticks = unitsOwn(function (n) { return n.nodeType === 1 ? n.dataset.mid || null : null; });
Object.assign(PV.units, { stream: 1, ticks: 1 });
/* 有界窗口（组件库唯一的流窗口机制）：一条流可以只画最近的一段单元。回放（播放器模型带 rp）把
   “加载更早”不断读到的消息加在数据里，但画出来的始终只有最近 REPLAY_STREAM_WINDOW 条——更早的
   仍在数据里，回放走到那一步时照常出现，DOM 不会随加载次数线性增长。普通消息流没有 player / rp，
   全部照画；块也可以自己声明 window 用同一个机制。 */
const REPLAY_STREAM_WINDOW = 12;
function streamWindowOf(b, sc, root) {
  const declared = Math.floor(Number(pv(b.window, sc, root)));
  if (declared > 0) return declared;
  return sc && sc.player && sc.rp ? REPLAY_STREAM_WINDOW : 0;
}
const drawStreamBlock = PDL_BLOCKS.stream;
PDL_BLOCKS.stream = function (b, sc, root) {
  const limit = streamWindowOf(b, sc, root), items = limit ? pvList(b.from, sc, root) : null;
  if (!items || items.length <= limit) return drawStreamBlock(b, sc, root);
  const html = drawStreamBlock(Object.assign({}, b, { from: items.slice(-limit) }), sc, root),
    start = items.length - limit;
  return html.replace('<div class="stream-list"', '<div class="stream-list" data-window="' + limit + '" data-window-start="' + start + '"');
};
