/* 石墨 · 侧栏底下是这个家：叠着站一排猫，行尾是进设置的齿轮。
   猫：平时就是一排头像，后一只压着前一只的边，不带环。间距跟着这一排的宽度走：放得下就压 4px，放不下均匀挤紧——
   拖宽拖窄侧栏、多几只猫都不用收起来（超过十二只才收成「+N」，点它去成员列表）。
   指到哪只，哪只鼓起来：放大一点、浮到最上面、外面长出它的猫粮环（g1-bowl.js 给数），它前面的往左让、后面的往右让，别的照旧叠着。
   被指到的那只自己不挪位置——指针底下的东西不会跑。停一下出这只猫的名片（默认主题给消息作者行声明的那张 memberCard，
   这里说自己也是那个放置处就有），名片固定在这一排的左上方，不跟着每只猫挪；点一下去它的成员页。
   平时猫粮什么都不画——不到两成、吃完了也一样，常态下的一圈会被读成「它在干活」；只有正在跑的猫带默认主题的那一圈执行圈。
   「鼓起的是哪只」记在这支脚本里（CREW.on），不靠样式的 :hover：指针从头像挪到名片上，这只猫要接着鼓着，直到名片关掉；
   从一只挪到另一只，前一只马上放下，不等名片换过去（两只一起鼓，中间那只会被挤着来回抖一下）。
   指针进出时直接改页面上的属性（data-on），宿主重画时 cat() 再按同一个值画，所以重画不会把它弄丢。
   名片关掉时宿主只重画浮层、不重画侧栏，所以「名片关了，把那只放下」得自己看：指针离开这一排或名片后过一会儿看一眼，
   按键、点击之后也看一眼（Esc、点外面、点「@它」都会关名片）。
   齿轮：设置的入口。侧栏上面那几行是去看东西的地方（新对话、待办、全部作品）；设置是调这个家的地方，和猫放在一起，一直在。
   默认主题的侧栏外壳只有一个页脚位，放的是回收站。回收站挨着猫会被读成「把猫删掉」，石墨把它挪进了侧栏顶上的「更多操作」菜单
   （推导脚本抄了一份外壳视图 nav.cafe.shell，去掉页脚、给菜单加一项），这里包一层外壳的画法，把页脚画成这一行。
   头像走组件库的 whoAva，名单走身份数据 WHO_DATA，不自己读应用的数据；齿轮是组件库的图标按钮，按入口的名字打开
   （open { ref: settings }，和命令面板里那一项一样）——入口本身还登记在默认主题放它的那个槽里（窄栏底部，石墨不画窄栏）。
   猫的正上方浮着「正在读取插件入口…」那一行：宿主把它画在标题和列表之间、占一行，读完一撤，下面整栏往上跳一下。
   石墨把宿主那一条藏掉（g2-shell.css），在这里按宿主的画法（pluginEntriesStatus，字、状态、重试按钮都是它的）再画一份，
   放进页脚、浮在列表上面，不占位。这个盒子一直在：读完以后里面留着上一次的内容，让它淡出去——跟着状态一起撤掉就没有淡出了 */
'use strict';
(function () {
  const base = navShell, MAX = 12;
  const CREW = { on: '', crew: false };   /* on：鼓起的那只（成员 id）；crew：最近一次悬停会打开东西的元素是不是这一排里的 */
  let shown = '';
  function faces() { return document.querySelectorAll('.g-crew > .g-cat > .avatar'); }
  function face(id) { const all = faces(); for (let i = 0; i < all.length; i++) if (all[i].dataset.who === id) return all[i]; return null; }
  function idOf(el) { const a = el && el.closest ? el.closest('.g-crew > .g-cat > .avatar') : null; return a ? a.dataset.who || '' : ''; }
  /* 这只猫的名片是不是开着（而且是从这一排打开的：正文里指作者头像开的同一只猫的名片不算） */
  function carded(id) { return CREW.crew && typeof CS === 'object' && !!CS && CS.memberCard === id; }
  function put(id) {
    if (CREW.on === id) return;
    CREW.on = id;
    faces().forEach(function (a) { a.parentElement.toggleAttribute('data-on', !!id && a.dataset.who === id); });
  }
  /* 鼓着的那只该不该放下：它的名片没开着（或者不是这一排开的），指针和键盘也都不在它上面 */
  function settle() { if (!CREW.on || carded(CREW.on)) return; const a = face(CREW.on); if (!a || !a.matches(':hover, :focus-visible')) put(''); }
  function later(ms0) { setTimeout(settle, ms0); }
  document.addEventListener('pointerover', function (e) {
    if (e.pointerType === 'touch' || !e.target.closest) return;
    settle();
    const hov = e.target.closest('[data-hover]'), id = idOf(e.target);
    if (hov) CREW.crew = !!hov.closest('.g-crew');
    if (!id) return;
    /* 已经有名片开着：下一张直接换上，不再淡入一次（g5-bowl.css 认这个标记） */
    document.documentElement.toggleAttribute('data-g-swap', typeof CS === 'object' && !!CS && !!CS.memberCard);
    put(id);
  }, true);
  document.addEventListener('pointerout', function (e) {
    if (!CREW.on || !e.target.closest) return;
    const id = idOf(e.target);
    if (id && id === CREW.on && idOf(e.relatedTarget) !== id && !carded(id)) { put(''); return; }
    /* 名片开着的那只先不放：宿主在指针离开后留 --reveal-hold 才关名片（这一排上是短的那个数，见下面），关了之后再看 */
    if (id || e.target.closest('.pop-host[data-pop="memberCard"]')) later((typeof ms === 'function' ? ms('--reveal-hold') : 600) + 80);
  }, true);
  ['keydown', 'click'].forEach(function (k) { document.addEventListener(k, function () { if (CREW.on) { later(0); later(120); } }, true); });
  document.addEventListener('focusin', function (e) { const id = idOf(e.target); if (id && e.target.matches(':focus-visible')) put(id); });
  document.addEventListener('focusout', function (e) { const id = idOf(e.target); if (id && id === CREW.on && !carded(id)) put(''); });
  /* 一只猫：垫在下面的圆（和侧栏同色，叠着时是头像之间那道缝）+ 头像 + 猫粮环（底环和一段弧，--q 是剩下的百分数）。
     data-food：ok / low / out 是有读数时的三档；none 是这个账号能查但现在没有读数（环画成一圈点）；查不了的不带这个属性。
     --i 是第几只，位置全靠它算（g2-shell.css） */
  function cat(m, i) {
    const food = typeof gBowl === 'function' ? gBowl(m.id) : null, has = !!food && food.left != null;
    const place = typeof PDL_WHO === 'object' && PDL_WHO.member && PDL_WHO.member.hover ? PDL_WHO.member.at : '';
    return '<span class="g-cat" style="--i:' + i + ';--q:' + (has ? food.left : 0) + '"' + (has ? ' data-food="' + (food.out ? 'out' : food.low ? 'low' : 'ok') + '"' : food && food.none ? ' data-food="none"' : '') + (m.id === CREW.on ? ' data-on' : '') + '><span class="g-disc"></span>' +
      whoAva({ kind: 'member', id: m.id }, { size: 's', click: true, tip: m.name, place: place }) +
      '<svg class="g-ring" viewBox="0 0 28 28" aria-hidden="true"><circle cx="14" cy="14" r="13.25"/><circle cx="14" cy="14" r="13.25" pathLength="100"/></svg></span>';
  }
  navShell = function (o) {
    if (o.scrollId !== 'cafe-nav-scroll') return base(o);
    const all = WHO_DATA.members(), seen = all.length > MAX ? all.slice(0, MAX - 1) : all, rest = all.slice(seen.length).map(function (m) { return m.name; }).join('、');
    if (typeof gBowlWatch === 'function') gBowlWatch(all);
    if (CREW.on && !carded(CREW.on)) { const a = face(CREW.on); if (!a || !a.matches(':hover, :focus-visible')) CREW.on = ''; }   /* 重画时也按同一条规矩，画出来的就是对的 */
    const more = rest ? '<button type="button" class="g-cat g-more" style="--i:' + seen.length + '" data-act="open" data-ref="members" data-tip="' + h(rest) + '" aria-label="' + h(rest) + '">+' + (all.length - seen.length) + '</button>' : '';
    const gear = btn(tc('ext.settings'), { iconOnly: true, icon: 'gear', sm: true, act: 'open', data: ' data-ref="settings"' });
    const now = typeof pluginEntriesStatus === 'function' ? pluginEntriesStatus() : '';
    if (now) shown = now;
    const note = '<div class="g-note"' + (now ? ' data-on' : ' aria-hidden="true"') + '>' + shown + '</div>';
    return base(Object.assign({}, o, { foot: note + '<span class="g-crew" style="--n:' + (seen.length + (rest ? 1 : 0)) + '">' + seen.map(cat).join('') + more + '</span>' + gear }));
  };
})();
/* 这一排的名片来得快、走得也快。宿主的悬停规则全站共用两个时长：指针停 --tip-delay 才出（0.7 秒）、离开后留 --reveal-hold 才关（0.6 秒），
   是给正文里一划而过的头像定的；侧栏底这一排是专门伸手来看的，等这么久显得钝。
   两个时长宿主都从 ms() 取。这里包一层：只有指针落在这一排上、或者离开的是从这一排打开的名片时，换成短的；别处照旧。
   留的时间要比出的时间长：从一只猫挪到旁边一只，新名片先到，旧的那次「该关了」才来检查，名片不会闪一下 */
(function () {
  if (typeof ms !== 'function') return;
  const base = ms, QUICK = { '--tip-delay': 120, '--reveal-hold': 180 };
  let on = false, from = null;
  ms = function (name) { return on && QUICK[name] != null ? QUICK[name] : base(name); };
  function crew(el) { return !!(el && el.closest && el.closest('.g-crew')); }
  document.addEventListener('mouseover', function (e) {
    on = crew(e.target);
    const t = e.target.closest ? e.target.closest('[data-hover]') : null;
    if (t) from = t;
  }, true);
  document.addEventListener('pointerout', function (e) {
    on = crew(e.target) || (crew(from) && !!(e.target.closest && e.target.closest('.pop-host[data-pop="' + from.dataset.hover + '"]')));
  }, true);
})();
