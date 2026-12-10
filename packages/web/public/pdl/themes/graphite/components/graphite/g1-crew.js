/* 石墨 · 侧栏底下是这个家：站着一排猫，行尾是进设置的齿轮。
   猫：这个家里有谁，各自的猫粮还剩多少（头像外面那一圈弧，g1-bowl.js 给数），谁正在跑（跑的时候那一圈换成状态的颜色）。
   悬停出这只猫的名片（默认主题给消息作者行声明的那张 memberCard，这里说自己也是那个放置处就有），点一下去它的成员页。
   每只猫都有一圈底环，没有读数的只有底环：这一排的左边线和间距才是齐的。最多站六只；再多就站五只，其余收成「+N」，点它去成员列表。
   齿轮：设置的入口。侧栏上面那几行是去看东西的地方（新对话、待办、全部作品、记忆）；设置是调这个家的地方，和猫放在一起，一直在。
   默认主题的侧栏外壳只有一个页脚位，放的是回收站。回收站挨着猫会被读成「把猫删掉」，石墨把它挪进了侧栏顶上的「更多操作」菜单
   （推导脚本抄了一份外壳视图 nav.cafe.shell，去掉页脚、给菜单加一项），这里包一层外壳的画法，把页脚画成这一行。
   头像走组件库的 whoAva，名单走身份数据 WHO_DATA，不自己读应用的数据；齿轮是组件库的图标按钮，按入口的名字打开
   （open { ref: settings }，和命令面板里那一项一样）——入口本身还登记在默认主题放它的那个槽里（窄栏底部，石墨不画窄栏）。
   猫的正上方浮着「正在读取插件入口…」那一行：宿主把它画在标题和列表之间、占一行，读完一撤，下面整栏往上跳一下。
   石墨把宿主那一条藏掉（g2-shell.css），在这里按宿主的画法（pluginEntriesStatus，字、状态、重试按钮都是它的）再画一份，
   放进页脚、浮在列表上面，不占位。这个盒子一直在：读完以后里面留着上一次的内容，让它淡出去——跟着状态一起撤掉就没有淡出了 */
'use strict';
(function () {
  const base = navShell, MAX = 6;
  let shown = '';
  /* 一只猫：底环 + 弧（--q 是剩下的百分数，没有读数时弧不画）+ 头像。环是 28 见方的一格，头像 22，中间隔 1.5 */
  function cat(m) {
    const food = typeof gBowl === 'function' ? gBowl(m.id) : null, has = !!food && food.left != null;
    const place = typeof PDL_WHO === 'object' && PDL_WHO.member && PDL_WHO.member.hover ? PDL_WHO.member.at : '';
    return '<span class="g-cat"' + (has ? ' data-food="' + (food.out ? 'out' : food.low ? 'low' : 'ok') + '"' : '') + '><svg class="g-ring" viewBox="0 0 28 28" aria-hidden="true"><circle cx="14" cy="14" r="13.25"/><circle cx="14" cy="14" r="13.25" pathLength="100" style="--q:' + (has ? food.left : 0) + '"/></svg>' +
      whoAva({ kind: 'member', id: m.id }, { size: 's', click: true, tip: m.name, place: place }) + '</span>';
  }
  navShell = function (o) {
    if (o.scrollId !== 'cafe-nav-scroll') return base(o);
    const all = WHO_DATA.members(), seen = all.length > MAX ? all.slice(0, MAX - 1) : all, rest = all.slice(seen.length).map(function (m) { return m.name; }).join('、');
    if (typeof gBowlWatch === 'function') gBowlWatch(all);
    const more = rest ? '<button type="button" class="g-cat g-more" data-act="open" data-ref="members" data-tip="' + h(rest) + '" aria-label="' + h(rest) + '">+' + (all.length - seen.length) + '</button>' : '';
    const gear = btn(tc('ext.settings'), { iconOnly: true, icon: 'gear', sm: true, act: 'open', data: ' data-ref="settings"' });
    const now = typeof pluginEntriesStatus === 'function' ? pluginEntriesStatus() : '';
    if (now) shown = now;
    const note = '<div class="g-note"' + (now ? ' data-on' : ' aria-hidden="true"') + '>' + shown + '</div>';
    return base(Object.assign({}, o, { foot: note + '<span class="g-crew">' + seen.map(cat).join('') + more + '</span>' + gear }));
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
