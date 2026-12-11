/* 石墨 · 「发给谁」的下拉：只列猫，每行行尾写着这只猫现在用的模型；点行尾的模型，旁边开出这只猫的模型和推理强度，点一下就改。
   开关、能选哪些猫、谁被选中都是默认主题那个下拉的（弹层 chat.pop、视图模型 chatPop 的 members，点猫 = 把 cs.target 设成它，照旧一下就关）；
   theme.yaml 里只把「发给谁」这一种交给这个组件画，别的种类照旧，见推导脚本的 chatPop。
   猫的行用组件库的通用行（lrow）拼：和默认下拉的行一个样子，只是行尾那一格换成一个按钮（模型的名字，后面一格放勾或箭头）。
   同名又同模型的两只猫（同一个品种的两个型号是两只各自独立的猫）名字后面补上 @ 名。
   旁边那一块优先开在下拉的右边（行尾的箭头朝右），右边放不下才去左边，窄屏叠在上面；箭头跟着实际的方向转，见 place()。
   旁边那一块改的是这只猫自己的设置（成员页「模型与接入」里的模型、「高级」里的推理强度），到处生效，不是只管这条对话；
   这只猫接着原来的会话往下聊，只是下一条起换了模型：
   - 读：成员设置 chatRead('memberSettings')；模型列表走成员页读列表的同一个宿主动作 memberRuntimeModels。
     插件带的猫按插件问一次（它报的「工具自己现在用哪个模型、哪一档」最准，写在「默认」那一行的行尾），登录在本机工具里的
     Claude Code / Codex 再按本机工具问一次（它列得出全部模型和每个模型的档位，插件那份只有当前这一个）。
     列表留一份在本机；指到按钮时就开始读（先读会发给的那只），点开时不用等。
   - 写：成员页保存用的同一个宿主动作 memberSave，带上读到时的版本号；被别处改过会失败，提示再试。
   「默认」= 不指定，跟随工具自己的设置（成员页里叫「跟随工具设置」，悬停时写的就是这一句）。
   推理强度是一排格子：圆点是「默认」，往右一档比一档高，指到哪一档右边写它的名字；跟随工具时格子淡淡地亮到工具现在的那一档。
   只管模型和强度两样，别的（客户端、账号、速度……）点「推理强度」后面的齿轮去成员页。读不到列表时只有「默认」和现在存着的那一个。 */
'use strict';
(function () {
  const TOOL = { openai: 'codex', anthropic: 'claude' };
  const TIER = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
  const KEEP = 10 * 60 * 1000;
  const G = { q: '', at: '', fresh: false, lists: {}, busy: {} };   /* at：旁边那一块开着的是哪只猫 */
  /* 引擎只重画读过的状态变了的那几块。模型列表读回来、保存开始和结束都不在它跟踪的状态里，
     所以另记一个数：组件画的时候读它，这几件事发生时改它再重画 */
  S.gPick = 0;
  function repaint() { S.gPick = (S.gPick || 0) + 1; render(true); }

  function settings() { try { return (chatRead('memberSettings') || {}).cats || []; } catch (e) { return []; } }
  function ask(body) { return Promise.resolve().then(function () { return chatPort.action('memberRuntimeModels', { value: JSON.stringify(body) }); }).catch(function () { return null; }); }
  function usable(x) { return x && Array.isArray(x.models) && x.models.length ? x : null; }
  function opts(list) { return (list || []).map(function (x) { return typeof x === 'string' ? { value: x, label: x } : x; }).filter(function (x) { return x && x.value; }); }
  function tier(x) { return TIER[x.value] || x.label || x.value; }

  /* 有的工具只给代号（Claude Code 的 Fable、Opus），是哪一版写在说明的开头（「Fable 5.2 · …」）：对得上就用带版本的名字 */
  function named(m) {
    const label = m.label || m.value, first = String(m.description || '').split(' · ')[0].trim();
    return first.length > label.length && first.length <= label.length + 12 && first.toLowerCase().indexOf(label.toLowerCase() + ' ') === 0 ? first : label;
  }
  /* 自己没有版本、指向别的模型的那几行（Default → Opus 5.5）：行尾写它现在指向谁 */
  function points(m, models) {
    if (!m.resolvedModel || named(m) !== (m.label || m.value)) return undefined;
    const to = models.find(function (x) { return x !== m && x.resolvedModel === m.resolvedModel && named(x) !== (x.label || x.value); });
    return to ? named(to) : undefined;
  }
  /* 行里写的名字：行尾另写了「它指向谁」的那几行，名字后面括号里的补充（Default (recommended)）不写，悬停时看得到全名 */
  function brief(m, models) {
    const full = named(m);
    return points(m, models) ? full.replace(/\s*[(（][^()（）]*[)）]\s*$/, '') || full : full;
  }

  /* 问本机工具要完整列表比较慢（Codex 要两三秒）：同时最多问两只，别的排着；点开了哪只，哪只插到最前面 */
  const Q = { n: 0, wait: [] };
  function queue(id, fn) {
    return new Promise(function (done) {
      const run = function () { Q.n++; fn().then(function (x) { Q.n--; const next = Q.wait.shift(); if (next) next.run(); done(x); }); };
      if (Q.n < 2) run(); else Q.wait.push({ id: id, run: run });
    });
  }
  function hurry(id) { const i = Q.wait.findIndex(function (w) { return w.id === id; }); if (i > 0) Q.wait.unshift(Q.wait.splice(i, 1)[0]); }

  /* 一只猫的模型列表：按它现在的接法记着；接法或模型变了重新读，读到之前先留着上一份。
     分两步：插件那一问很快，先拿它把「现在用哪个模型」写上；本机工具那一问慢，回来了再换成完整的列表。
     读全了的那份留在本机（store 的 gPick）：下次打开、刷新之后都先画留着的，超过十分钟的在后面悄悄重读一遍。
     本机工具这次没答上来（short）：列表接着用上一份、不往本机存，下次指到按钮或点开这只猫时再问 */
  function list(cat) {
    const f = cat.form, custom = !!(f.cliConfigArgs || []).length, had = G.lists[cat.id];
    const key = [f.clientId, f.carrier, f.acpAgentProvider, f.accountRef, f.configurationSource, f.defaultModel, custom].join('|');
    if (had && had.key === key) return had;
    const saved = (store.get('gPick', {}) || {})[cat.id], warm = saved && saved.key === key && saved.value ? saved : null;
    const st = G.lists[cat.id] = { key: key, loading: !warm, short: false, value: warm ? warm.value : had ? had.value : null };
    if (warm && Date.now() - warm.at < KEEP) return st;
    const tool = !f.accountRef && f.configurationSource === 'native_tool' && TOOL[f.clientId];
    const merge = function (own, mine) {
      const prev = st.value, src = usable(mine) || usable(own), keep = !usable(mine) && prev && prev.models.length > (src ? src.models.length : 0);
      return { models: keep ? prev.models : src ? src.models : [], efforts: keep ? prev.efforts : opts(src && src.effortOptions),
        model: (own && own.configuredModel) || (mine && mine.defaultModel) || (prev ? prev.model : ''), effort: (own && own.configuredEffort) || (mine && mine.defaultEffort) || (prev ? prev.effort : '') };
    };
    (f.acpAgentProvider ? ask({ ref: f.acpAgentProvider, accountRef: f.accountRef || undefined, model: f.defaultModel || undefined, customStartup: custom, refresh: false }) : Promise.resolve(null)).then(function (own) {
      if (G.lists[cat.id] !== st) return null;
      if (own && tool) { st.value = merge(own, null); repaint(); }
      return (tool ? queue(cat.id, function () { return ask({ runtimeId: tool, catId: cat.id, customStartup: custom, refresh: false }); }) : Promise.resolve(null)).then(function (mine) {
        if (G.lists[cat.id] !== st) return;
        const next = merge(own, mine);
        st.loading = false; st.short = !!tool && !usable(mine);
        if (next.models.length || next.model) {
          st.value = next;
          if (!st.short) { const all = store.get('gPick', {}) || {}; all[cat.id] = { key: key, at: Date.now(), value: next }; store.set('gPick', all); }
        } else if (!warm) st.value = next;   /* 这次什么都没读到：本机留着的那份接着用 */
        repaint();
      });
    });
    return st;
  }
  /* 上次本机工具没答上来的，再问一次（只在人指到按钮、点开这只猫时，不自己反复问） */
  function again(id) { const st = G.lists[id]; if (st && st.short && !st.loading) st.key = ''; }
  /* 一只猫现在的样子：存着的模型和强度（正在保存的先算上）、能选的模型、工具自己的那一个、能选的档位、行尾写什么。
     列表一点都还没读到时，行尾先写它接的工具（Claude Code、Codex 这类） */
  function look(cat) {
    const f = cat.form, st = G.lists[cat.id], v = st ? st.value : null, busy = G.busy[cat.id] || {};
    const model = busy.defaultModel != null ? busy.defaultModel : f.defaultModel || '', effort = busy.cliEffort != null ? busy.cliEffort : f.cliEffort || '';
    const models = v ? v.models.slice() : [], known = function (id) { return models.find(function (m) { return m.value === id; }) || models.find(function (m) { return m.resolvedModel === id; }); };
    let now = model ? known(model) : null;
    if (model && !now) { now = { value: model, label: model }; models.unshift(now); }
    const usual = v && v.model ? known(v.model) || { value: v.model, label: v.model } : null, basis = now || usual;
    const tiers = basis && opts(basis.efforts).length ? opts(basis.efforts) : v ? v.efforts : [];
    return { v: v, model: model, effort: effort, models: models, now: now, usual: usual, tiers: tiers, label: basis ? brief(basis, models) : (cat.client || {}).label || '' };
  }
  function row(x) { return popEntry(Object.assign({ stay: true }, x)); }

  /* 猫的一行：点行 = 发给它（下拉关掉）；行尾的按钮 = 开 / 收这只猫的那一块（下拉不关）。
     按钮后面固定留一格：平时放勾（发给的是它），指到这一行换成箭头，见 g9-reveal.css——有勾没勾，模型的名字都对在一条线上 */
  function catRow(m, cat, L, twin) {
    const label = L ? L.label : '';
    const slot = '<span class="g-pick-slot">' + (m.selected ? '<span class="g-pick-on">' + icon('check', 14) + '</span>' : '') + (cat ? '<span class="g-pick-go">' + icon('right', 14) + '</span>' : '') + '</span>';
    const tail = cat ? '<button type="button" class="g-pick-cfg"' + actAttrs('gPickOpen', { id: cat.id }) + ' data-stay aria-expanded="' + (G.at === cat.id) + '" aria-label="' + h(m.name + (label ? ' · ' + label : '')) + '">' + '<span class="g-pick-model">' + h(label) + '</span>' + slot + '</button>'
      : '<span class="g-pick-cfg">' + slot + '</span>';
    return lrow({ layout: 'record', hook: 'pop-opt', act: 'set', data: argAttrs({ path: 'cs.target', v: m.id }), lead: whoAva(m.id, { size: 's', tip: false }),
      title: h(m.name) + (twin && m.handle ? ' <span class="muted">' + h(m.handle) + '</span>' : ''), cur: !!m.selected, cols: [{ w: 'ctl', v: tail }] });
  }
  /* 旁边那一块：模型一列，下面一行推理强度。放哪一边、多高是画完之后量的，见 place() */
  function sideHtml(m, cat, L) {
    const usualLabel = tc('graphite.pick.usual'), follow = tc('memberForm.runtime.follow'), find = tc('graphite.pick.find'), more = tc('graphite.pick.more');
    const rows = row({ title: usualLabel, value: L.usual ? named(L.usual) : undefined, why: follow, cur: !L.model, act: 'gPickModel', args: { id: cat.id, v: '' } }) +
      L.models.map(function (x) { const name = brief(x, L.models), full = named(x); return row({ title: name, value: points(x, L.models), cur: x === L.now, why: (name === full ? '' : full + ' · ') + (x.description || '') || undefined, act: 'gPickModel', args: { id: cat.id, v: x.value } }); }).join('');
    const search = L.models.length > 7 ? '<div class="g-pick-find">' + icon('search', 14) +
      '<input id="g-pick-q" data-input="gPickQ" data-on-enter="gPickFirst" value="' + h(G.q) + '" placeholder="' + h(find) + '" aria-label="' + h(find) + '" autocomplete="off" spellcheck="false"></div>' : '';
    const tiers = L.tiers, usual = (L.v && L.v.effort) || '', nameOf = function (v) { return tier(tiers.find(function (t) { return t.value === v; }) || { value: v }); };
    const level = tiers.map(function (t) { return t.value; }).indexOf(L.effort || usual), rest = L.effort ? nameOf(L.effort) : usualLabel;
    const dot = '<button type="button" class="g-pick-dot"' + actAttrs('gPickEffort', { id: cat.id, v: '' }) + ' data-stay data-say="' + h(usualLabel) + '"' + (L.effort ? '' : ' aria-current="true"') +
      ' aria-label="' + h(usualLabel) + '" data-tip="' + h(follow + (usual ? ' · ' + nameOf(usual) : '')) + '"></button>';
    const bars = tiers.map(function (t, i) {
      return '<button type="button" class="g-pick-bar' + (i <= level ? ' on' : '') + '"' + actAttrs('gPickEffort', { id: cat.id, v: t.value }) + ' data-stay data-say="' + h(tier(t)) + '" style="--h:' + (6 + i * 14 / Math.max(1, tiers.length - 1)).toFixed(1) + 'px"' +
        (t.value === L.effort ? ' aria-current="true"' : '') + ' aria-label="' + h(tier(t)) + '"></button>';
    }).join('');
    const gear = '<button type="button" class="g-pick-more"' + actAttrs('open', { page: 'member', p: cat.id }) + ' data-tip="' + h(more) + '" aria-label="' + h(more) + '">' + icon('gear', 14) + '</button>';
    return '<div class="g-pick-side' + (G.fresh ? ' fresh' : '') + '" role="group" aria-label="' + h(m.name) + '">' + search +
      '<div class="g-pick-list g-pick-opts scroll">' + rows + '<div class="g-pick-none" hidden>' + h(tc('classify.noMatch')) + '</div></div><div class="g-pick-sep" role="separator"></div>' +
      '<div class="g-pick-tiers' + (L.effort ? '' : ' usual') + '"><span class="g-pick-tl">' + h(tc('memberForm.fields.reasoningEffort')) + '</span>' + gear +
      '<span class="g-pick-tv" data-rest="' + h(rest) + '">' + h(rest) + '</span><span class="g-pick-bars">' + dot + bars + '</span></div></div>';
  }

  PDL_COMPONENTS.gPicker = function (p, sc, root) {
    const vm = root || {}, members = vm.members || [], all = settings();
    void S.gPick;   /* 读一下，引擎才知道这一块跟着它重画 */
    const cats = members.map(function (m) { return all.find(function (c) { return c.id === m.id && c.form; }) || null; });
    const at = G.at ? cats.find(function (c) { return c && c.id === G.at; }) : null;
    if (G.at && !at) G.at = '';
    cats.forEach(function (c) { if (c) list(c); });
    const looks = cats.map(function (c) { return c ? look(c) : null; }), seen = {};
    members.forEach(function (m, i) { const k = m.name + '|' + (looks[i] ? looks[i].label : ''); seen[k] = (seen[k] || 0) + 1; });
    const rows = members.map(function (m, i) { return catRow(m, cats[i], looks[i], seen[m.name + '|' + (looks[i] ? looks[i].label : '')] > 1); }).join('');
    const side = at ? sideHtml(members[cats.indexOf(at)], at, looks[cats.indexOf(at)]) : '';
    return floatHtml({ cls: 'pop' + (vm.up ? ' up' : '') + ' fit g-pick', label: tc('composerPop.heading.target'), attrs: ' data-page="' + h(vm.page || 'target/') + '"', body: '<div class="g-pick-list g-pick-cats scroll">' + rows + '</div>' + side, bare: true });
  };
  A.gPickOpen = function (d) { G.at = G.at === d.id ? '' : d.id; G.q = ''; G.fresh = !!G.at; if (G.at) { again(G.at); hurry(G.at); } repaint(); };

  /* 旁边那一块放哪儿：下拉右边放得下就放右边（行尾的箭头朝右），不然左边，都放不下（窄屏）就叠在下拉的上面或下面；
     下拉一画出来就先定好是哪一边，记在下拉上（data-side、data-side-v），行尾的箭头照它转向，见 g5-picker.css。
     下拉在屏幕下半截时两块底边对齐、往上长，在上半截时顶边对齐、往下长；高度不超过屏幕里剩下的地方。
     刚开出来时把焦点放进去（有搜索框就是它），键盘接着就能选 */
  function place() {
    const pop = document.querySelector('.g-pick');
    if (!pop) { G.at = ''; G.q = ''; G.fresh = false; return; }
    const side = pop.querySelector(':scope > .g-pick-side'), box = pop.getBoundingClientRect(), gap = 6, edge = 8;
    const w = side ? side.offsetWidth : Math.min(parseFloat(getComputedStyle(pop).getPropertyValue('--g-pick-side')) || 0, innerWidth - 2 * edge);
    const at = innerWidth - box.right - gap - w >= edge ? 'right' : box.left - gap - w >= edge ? 'left' : 'over', up = box.top + box.height / 2 > innerHeight / 2;
    pop.dataset.side = at; pop.dataset.sideV = up ? 'up' : 'down';
    if (!side) { G.fresh = false; return; }
    const room = at === 'over' ? (up ? box.top : innerHeight - box.bottom) - gap - edge : (up ? box.bottom : innerHeight - box.top) - edge;
    side.dataset.at = at; side.dataset.v = up ? 'up' : 'down';
    side.style.setProperty('--g-pick-max', Math.max(160, Math.floor(room)) + 'px');
    side.style.setProperty('--g-pick-x', (at === 'over' ? Math.max(edge - box.left, Math.min(0, innerWidth - edge - box.left - w)) : 0) + 'px');
    if (G.fresh) { G.fresh = false; const first = side.querySelector('#g-pick-q') || side.querySelector('.lr-head[aria-current]') || side.querySelector('.lr-head'); if (first) first.focus({ preventScroll: true }); }
  }
  /* 指到（或键盘走到）哪一档，右边先写出它的名字；挪开写回现在的 */
  function say(e) {
    const b = e.target && e.target.closest && e.target.closest('.g-pick-bars > button'), out = b && b.parentElement.parentElement.querySelector('.g-pick-tv');
    if (!out) return;
    const back = e.type === 'pointerout' || e.type === 'focusout';
    out.textContent = back ? out.dataset.rest : b.dataset.say;
    if (back) out.removeAttribute('data-peek'); else out.dataset.peek = b.dataset.v ? 'tier' : 'usual';
  }
  ['pointerover', 'pointerout', 'focusin', 'focusout'].forEach(function (n) { document.addEventListener(n, say); });

  /* 指到（或键盘走到）「发给谁」那个按钮时先把列表读上：先读点开会发给的那只，再读别的 */
  function ahead(e) {
    const hit = e.target && e.target.closest && e.target.closest('[data-act="popOpen"][data-pop="target"]');
    if (!hit || (e.relatedTarget && hit.contains(e.relatedTarget))) return;
    const all = settings().filter(function (c) { return c.form; });
    let to = {};
    try { to = chatRead('chatComposer').target.route || {}; } catch (err) { to = {}; }
    const first = all.find(function (c) { return c.id === CS.target; }) || all.find(function (c) { return to.name && c.nickname === to.name; }) || all[0];
    if (first) [first].concat(all.filter(function (c) { return c !== first; })).forEach(function (c) { again(c.id); list(c); });
  }
  document.addEventListener('pointerover', ahead);
  document.addEventListener('focusin', ahead);

  /* 搜索只是把对不上的行收起来（按行上的字和模型的标识比），不重画：输入框的光标不动 */
  function filter() {
    const box = document.querySelector('.g-pick-side > .g-pick-opts');
    if (!box) return;
    const q = G.q.trim().toLowerCase(); let shown = 0;
    box.querySelectorAll('.lr').forEach(function (r) {
      const head = r.querySelector('.lr-head'), on = !q || ((r.textContent || '') + ' ' + ((head && head.dataset.v) || '')).toLowerCase().indexOf(q) >= 0;
      r.hidden = !on; if (on) shown++;
    });
    const none = box.querySelector('.g-pick-none'); if (none) none.hidden = shown > 0;
  }
  INPUTS.gPickQ = function (e) { G.q = e.target.value; filter(); };
  A.gPickFirst = function () { const first = document.querySelector('.g-pick-side > .g-pick-opts .lr:not([hidden]) .lr-head'); if (first) first.click(); };
  onRender(function () { place(); filter(); });

  /* 宿主保存一只猫的设置时，先把要写的内容记在本机（sessionStorage 里 member-draft:…:<猫>），写成了才清掉；
     成员页再打开时拿它接着处理。所以：本来就留着一份（上次没写完，或成员页里被退回的修改）时这里不存，免得顶掉；
     这一次被退回（别处刚改过这只猫、或这个组合不被接受）留下的那份是这里自己造成的，清掉，不然成员页会当成没保存的修改。
     网络断了没有回音的那种留着：写没写进去还不知道，交给成员页核对 */
  function kept(id) {
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i) || '';
        if (k.indexOf('member-draft:v1:') === 0 && k.slice(-id.length - 1) === ':' + id) return { key: k, pending: !!(JSON.parse(sessionStorage.getItem(k) || 'null') || {}).pendingWrite };
      }
    } catch (e) { return null; }
    return null;
  }
  function save(id, patch) {
    const cat = settings().find(function (c) { return c.id === id; });
    if (!cat || !cat.form || G.busy[id]) return;
    if (Object.keys(patch).every(function (k) { return (cat.form[k] || '') === patch[k]; })) return;
    if (kept(id)) { toast(tc('graphite.pick.unsaved')); return; }
    G.busy[id] = patch; repaint();
    Promise.resolve().then(function () { return chatPort.action('memberSave', { id: id, expectedRevision: cat.configurationRevision || '', value: JSON.stringify(Object.assign({}, cat.form, patch)) }); })
      .then(function () { return chatDataRender(); }, function () {
        const left = kept(id);
        if (left && !left.pending) { try { sessionStorage.removeItem(left.key); } catch (e) { /* 清不掉就留着，下次点会提示去成员页 */ } }
        toast(tc('graphite.pick.failed'));
        /* 多半是这只猫刚在别处被改过：把它的设置重新读一遍，再点才带得上新的版本号（不等它，勾先回到原处） */
        Promise.resolve().then(function () { return chatPort.action('membersRead', {}); }).then(function () { return chatDataRender(); }).catch(function () { return null; });
      })
      .then(function () { delete G.busy[id]; repaint(); });
  }
  /* 换模型：现在指定的那一档新模型不支持的话，强度一起放回「默认」，不留一个配不上的组合 */
  A.gPickModel = function (d) {
    const cat = settings().find(function (c) { return c.id === d.id; }), st = cat && G.lists[cat.id], v = st && st.value, patch = { defaultModel: d.v || '' };
    if (cat && cat.form && cat.form.cliEffort && v) {
      const to = v.models.find(function (m) { return m.value === (d.v || v.model); }), can = to ? opts(to.efforts) : [];
      if (can.length && !can.some(function (t) { return t.value === cat.form.cliEffort; })) patch.cliEffort = '';
    }
    save(d.id, patch);
  };
  A.gPickEffort = function (d) { save(d.id, { cliEffort: d.v || '' }); };
})();
