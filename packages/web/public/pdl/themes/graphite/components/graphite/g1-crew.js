/* 石墨 · 侧栏底下站着一排猫：这个家里有谁，谁正在跑（头像外面那一圈，和别处的头像一起变），点一下去这只猫的成员页。
   默认主题的侧栏外壳只有一个页脚位，放的是回收站。这里包一层外壳的画法，把这排猫放进同一个页脚、排在回收站前面
   （回收站收成这一行右端的一个图标，见 g2-shell.css）。头像走组件库的 whoAva，名单走身份数据 WHO_DATA，不自己读应用的数据 */
'use strict';
(function () {
  const base = navShell;
  navShell = function (o) {
    if (o.scrollId !== 'cafe-nav-scroll') return base(o);
    const cats = WHO_DATA.members().map(function (m) { return whoAva({ kind: 'member', id: m.id }, { size: 's', click: true, tip: m.name }); }).join('');
    return base(cats ? Object.assign({}, o, { foot: '<span class="stack g-crew">' + cats + '</span>' + (o.foot || '') }) : o);
  };
})();
