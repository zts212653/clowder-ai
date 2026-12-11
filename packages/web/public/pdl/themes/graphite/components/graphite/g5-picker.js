/* 石墨 · 「发给谁」的下拉：左边一列猫，右边是其中一只猫的模型和推理强度，点一下就改。
   开关、能选哪些猫、谁被选中都是默认主题那个下拉的（弹层 chat.pop、视图模型 chatPop 的 members，点猫 = 把 cs.target 设成它）；
   theme.yaml 里只把「发给谁」这一种交给这个组件画，别的种类照旧，见推导脚本的 chatPop。
   和默认的下拉不同的一处：点了猫不关（右边换成它的模型），点别处或按 Esc 才关。
   右边是哪只猫的：选中发给谁的那只；还没选（自动分派）时是分派会落到的那只，再没有就是第一只。那一行垫着底色。
   右边两栏改的是这只猫自己的设置（成员页「模型与接入」里的模型、「高级」里的推理强度），到处生效，不是只管这条对话：
   - 读：成员设置 chatRead('memberSettings')；模型列表走成员页读列表的同一个宿主动作 memberRuntimeModels。
     插件带的猫按插件问一次（它报的「工具自己现在用哪个模型、哪一档」最准，写在「默认」那一行的行尾），登录在本机工具里的
     Claude Code / Codex 再按本机工具问一次（它列得出全部模型和每个模型的档位，插件那份只有当前这一个）。
     列表留一份在本机，指到按钮时就开始读：点开时不用等。
   - 写：成员页保存用的同一个宿主动作 memberSave，带上读到时的版本号；被别处改过会失败，提示再试。
   「默认」= 不指定，跟随工具自己的设置（成员页里叫「跟随工具设置」，悬停时写的就是这一句）。
   只管模型和强度两样，别的（客户端、账号、速度……）点搜索框右边的齿轮去成员页。读不到列表时只有「默认」和现在存着的那一个。 */
'use strict';
(function () {
  const TOOL = { openai: 'codex', anthropic: 'claude' };
  const TIER = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
  const KEEP = 10 * 60 * 1000;
  const G = { q: '', cat: '', lists: {}, busy: {} };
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

  /* 一只猫的模型列表：按它现在的接法记着；接法或模型变了重新读，读到之前先留着上一份。
     读到的那份也留在本机（store 的 gPick）：下次打开、刷新之后都先画留着的，超过十分钟的在后面悄悄重读一遍 */
  function list(cat) {
    const f = cat.form, custom = !!(f.cliConfigArgs || []).length, had = G.lists[cat.id];
    const key = [f.clientId, f.carrier, f.acpAgentProvider, f.accountRef, f.configurationSource, f.defaultModel, custom].join('|');
    if (had && had.key === key) return had;
    const saved = (store.get('gPick', {}) || {})[cat.id], warm = saved && saved.key === key && saved.value ? saved : null;
    const st = G.lists[cat.id] = { key: key, loading: !warm, value: warm ? warm.value : had ? had.value : null };
    if (warm && Date.now() - warm.at < KEEP) return st;
    const tool = !f.accountRef && f.configurationSource === 'native_tool' && TOOL[f.clientId];
    Promise.all([
      f.acpAgentProvider ? ask({ ref: f.acpAgentProvider, accountRef: f.accountRef || undefined, model: f.defaultModel || undefined, customStartup: custom, refresh: false }) : null,
      tool ? ask({ runtimeId: tool, catId: cat.id, customStartup: custom, refresh: false }) : null,
    ]).then(function (r) {
      if (G.lists[cat.id] !== st) return;
      const own = r[0] || null, mine = r[1] || null, full = usable(mine) || usable(own);
      const next = { models: full ? full.models : [], efforts: opts(full && full.effortOptions), model: (own && own.configuredModel) || (mine && mine.defaultModel) || '', effort: (own && own.configuredEffort) || (mine && mine.defaultEffort) || '' };
      st.loading = false;
      if (next.models.length || next.model) {
        st.value = next;
        const all = store.get('gPick', {}) || {}; all[cat.id] = { key: key, at: Date.now(), value: next }; store.set('gPick', all);
      } else if (!warm) st.value = next;   /* 这次没读到：本机留着的那份接着用 */
      repaint();
    });
    return st;
  }
  function row(x) { return popEntry(Object.assign({ stay: true }, x)); }

  PDL_COMPONENTS.gPicker = function (p, sc, root) {
    const vm = root || {}, members = vm.members || [], all = settings();
    void S.gPick;   /* 读一下，引擎才知道这一块跟着它重画 */
    let routed = null;
    try { const to = chatRead('chatComposer').target.route || {}; routed = members.find(function (m) { return (to.handle && m.handle === to.handle) || (to.name && m.name === to.name); }); } catch (e) { routed = null; }
    const at = members.find(function (m) { return m.selected; }) || routed || members[0], cat = at && all.find(function (c) { return c.id === at.id && c.form; });
    const cats = members.map(function (m) { return row({ lead: { who: m.id }, title: m.name, handle: ((all.find(function (c) { return c.id === m.id; }) || {}).client || {}).label, cur: m.selected, sel: !!cat && m.id === at.id, act: 'set', args: { path: 'cs.target', v: m.id } }); }).join('');
    let cols = '<div class="g-pick-col g-pick-cats"><div class="g-pick-list scroll">' + cats + '</div></div>';
    if (cat) {
      if (G.cat !== cat.id) { G.cat = cat.id; G.q = ''; }
      const f = cat.form, st = list(cat), v = st.value, busy = G.busy[cat.id] || {}, usualLabel = tc('graphite.pick.usual'), follow = tc('memberForm.runtime.follow');
      const model = busy.defaultModel != null ? busy.defaultModel : f.defaultModel || '', effort = busy.cliEffort != null ? busy.cliEffort : f.cliEffort || '';
      const models = v ? v.models.slice() : [], known = function (id) { return models.find(function (m) { return m.value === id; }) || models.find(function (m) { return m.resolvedModel === id; }); };
      let now = model ? known(model) : null;
      if (model && !now) { now = { value: model, label: model }; models.unshift(now); }
      const usual = v && v.model ? known(v.model) || { value: v.model, label: v.model } : null, basis = now || usual;
      let tiers = basis && opts(basis.efforts).length ? opts(basis.efforts) : v ? v.efforts : [];
      if (effort && !tiers.some(function (t) { return t.value === effort; })) tiers = [{ value: effort, label: effort }].concat(tiers);
      const modelRows = row({ title: usualLabel, value: usual ? named(usual) : undefined, why: follow, cur: !model, act: 'gPickModel', args: { id: cat.id, v: '' } }) +
        models.map(function (m) { return row({ title: named(m), value: points(m, models), cur: m === now, why: m.description, act: 'gPickModel', args: { id: cat.id, v: m.value } }); }).join('');
      const find = tc('graphite.pick.find'), more = tc('graphite.pick.more');
      cols += '<div class="g-pick-col g-pick-models"><div class="g-pick-find">' + icon('search', 14) +
        '<input id="g-pick-q" data-input="gPickQ" data-on-enter="gPickFirst" value="' + h(G.q) + '" placeholder="' + h(find) + '" aria-label="' + h(find) + '" autocomplete="off" spellcheck="false">' +
        '<button type="button" class="g-pick-more"' + actAttrs('open', { page: 'member', p: cat.id }) + ' data-tip="' + h(more) + '" aria-label="' + h(more) + '">' + icon('gear', 14) + '</button></div>' +
        '<div class="g-pick-list scroll">' + modelRows + '<div class="g-pick-none" hidden>' + h(tc('classify.noMatch')) + '</div></div></div>';
      if (st.loading || tiers.length || effort) {
        const known2 = v && v.effort ? tier(tiers.find(function (t) { return t.value === v.effort; }) || { value: v.effort }) : undefined;
        cols += '<div class="g-pick-col g-pick-effort"><div class="g-pick-head">' + h(tc('memberForm.fields.reasoningEffort')) + '</div><div class="g-pick-list scroll">' +
          row({ title: usualLabel, value: known2, why: follow, cur: !effort, act: 'gPickEffort', args: { id: cat.id, v: '' } }) +
          tiers.map(function (t) { return row({ title: tier(t), cur: t.value === effort, why: t.description, act: 'gPickEffort', args: { id: cat.id, v: t.value } }); }).join('') + '</div></div>';
      }
    }
    return floatHtml({ cls: 'pop' + (vm.up ? ' up' : '') + ' fit g-pick', label: tc('composerPop.heading.target'), attrs: ' data-page="' + h(vm.page || 'target/') + '"', body: cols, bare: true });
  };

  /* 指到（或键盘走到）「发给谁」那个按钮时先把列表读上：点开会画哪只猫的，就读哪只 */
  function ahead(e) {
    const hit = e.target && e.target.closest && e.target.closest('[data-act="popOpen"][data-pop="target"]');
    if (!hit || (e.relatedTarget && hit.contains(e.relatedTarget))) return;
    const all = settings().filter(function (c) { return c.form; });
    let to = {};
    try { to = chatRead('chatComposer').target.route || {}; } catch (err) { to = {}; }
    const cat = all.find(function (c) { return c.id === CS.target; }) || all.find(function (c) { return to.name && c.nickname === to.name; }) || all[0];
    if (cat) list(cat);
  }
  document.addEventListener('pointerover', ahead);
  document.addEventListener('focusin', ahead);

  /* 搜索只是把对不上的行收起来（按行上的字和模型的标识比），不重画：输入框的光标不动 */
  function filter() {
    const box = document.querySelector('.g-pick-models .g-pick-list');
    if (!box) { G.q = ''; return; }
    const q = G.q.trim().toLowerCase(); let shown = 0;
    box.querySelectorAll('.lr').forEach(function (r) {
      const head = r.querySelector('.lr-head'), on = !q || ((r.textContent || '') + ' ' + ((head && head.dataset.v) || '')).toLowerCase().indexOf(q) >= 0;
      r.hidden = !on; if (on) shown++;
    });
    const none = box.querySelector('.g-pick-none'); if (none) none.hidden = shown > 0;
  }
  INPUTS.gPickQ = function (e) { G.q = e.target.value; filter(); };
  A.gPickFirst = function () { const first = document.querySelector('.g-pick-models .g-pick-list .lr:not([hidden]) .lr-head'); if (first) first.click(); };
  onRender(filter);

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
