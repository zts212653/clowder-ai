/* 石墨 · 命令面板（⌘K / Ctrl K，或侧栏顶上的放大镜）：找对话，或者直接去某一页。
   开关、查询和搜到的对话都是侧栏搜索的（弹层 navFind、视图模型 VM.navFind、输入 navQ）。没打字时列最近的几个对话
   （侧栏对话列表的数据 VM.navThreads）和能去的地方（和侧栏那几个入口同一份文案）。
   「接上 Claude Code / Codex 里已有的会话」也列在这里（默认主题把它放在新对话页，石墨挪到侧栏的 ⋯ 菜单和这里，
   见推导脚本的 home）：点了开的是同一个弹窗（动作 modal、v: import），文案用默认主题那一句。
   theme.yaml 里把 nav.find 这个视图换成这一个组件、把弹层摆到窗口中间，见推导脚本 */
'use strict';
(function () {
  const GO = [['home', 'newchat', 'workbench.route.new'], ['attach', 'link', 'home.importSession'], ['inbox', 'inbox', 'inbox.title'], ['works', 'works', 'home.allWorks'], ['memory', 'memory', 'common.memory'], ['settings', 'gear', 'ext.settings'], ['trash', 'delete', 'trash.title']];
  /* 侧栏里的每个对话，带上它所在的项目：按项目分组时分组的键是 proj:<路径>，取路径最后一段；别的分组方式下不知道项目，就不写。
     没有项目的对话也成一组（proj:default），default 是宿主内部的叫法，同样不写 */
  function threads() {
    let vm = null;
    try { vm = VM.navThreads(); } catch (e) { vm = null; }
    const out = [];
    ((vm && vm.sections) || []).forEach(function (s) {
      const key = String(s.key || ''), project = key.indexOf('proj:') === 0 && key !== 'proj:default' ? key.slice(5).replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
      (s.rows || []).forEach(function (r) { out.push({ id: r.id, title: r.title, time: r.time, project: project }); });
    });
    return out;
  }
  /* 「新对话」走默认主题给这个入口声明的动作（newConversation，连地址一起换回首页）：只换页的话顶栏还留着上一个对话的名字 */
  function item(act, args, lead, text, trail) {
    return '<button type="button" class="g-pal-item"' + actAttrs(act, args) + '>' + lead + '<span class="g-pal-t">' + h(text || '') + '</span>' + (trail ? '<span class="g-pal-when">' + h(trail) + '</span>' : '') + '</button>';
  }
  PDL_COMPONENTS.gPalette = function (p, sc, root) {
    const vm = root || {}, typed = (vm.q || '').trim(), q = typed.toLowerCase(), all = threads(), where = {};
    all.forEach(function (t) { where[t.id] = t.project; });
    const found = typed ? (vm.items || []).map(function (t) { return { id: t.id, title: t.title, time: t.time, project: where[t.id] || '' }; })
      : all.slice().sort(function (a, b) { return (b.time || 0) - (a.time || 0); }).slice(0, 6);
    const go = GO.map(function (x) { return { ref: x[0], icon: x[1], label: tc(x[2]) }; }).filter(function (x) { return !q || x.label.toLowerCase().indexOf(q) >= 0; });
    const rows = found.map(function (t) { return item('thread', { id: t.id }, '', t.title, [t.project, t.time ? FORMATS.ago(t.time) : ''].filter(Boolean).join(' · ')); }).join('') +
      (found.length && go.length ? '<div class="g-pal-sep"></div>' : '') +
      go.map(function (x) { return x.ref === 'home' && typeof A.newConversation === 'function' ? item('newConversation', {}, icon(x.icon), x.label, '') : x.ref === 'attach' ? item('modal', { v: 'import' }, icon(x.icon), x.label, '') : item('open', x.ref === 'trash' ? { page: 'trash' } : { ref: x.ref }, icon(x.icon), x.label, ''); }).join('') +
      (vm.matches ? '<div class="g-pal-sep"></div>' + item('cafeSearchOrg', {}, '', tc('search.scope.orgLabel', vm.matches), '') : '');
    const find = tc('graphite.palette.find');
    return '<div role="dialog" class="g-pal" aria-label="' + h(tc('common.search')) + '"><div class="g-pal-in">' + icon('search') +
      '<input id="nav-q" data-input="navQ" data-on-enter="gPalGo" value="' + h(vm.q || '') + '" placeholder="' + h(find) + '" aria-label="' + h(find) + '" autocomplete="off"></div>' +
      '<div class="g-pal-list scroll">' + (rows || '<div class="g-pal-none">' + h(tc('classify.noMatch')) + '</div>') + '</div></div>';
  };
  /* 回车：开第一项 */
  A.gPalGo = function () { const first = document.querySelector('.g-pal-list .g-pal-item'); if (first) first.click(); };
  /* ⌘K / Ctrl K 打开；面板开着时上下键在输入框和各项之间走 */
  KEY_FNS.push(function (e) {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); A.searchOpen({}); return true; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return false;
    const pal = document.querySelector('.g-pal');
    if (!pal) return false;
    const stops = [pal.querySelector('input')].concat(Array.prototype.slice.call(pal.querySelectorAll('.g-pal-item'))), at = stops.indexOf(document.activeElement);
    const next = stops[Math.max(0, Math.min(stops.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) { e.preventDefault(); next.focus({ preventScroll: true }); next.scrollIntoView({ block: 'nearest' }); }
    return true;
  });
})();
