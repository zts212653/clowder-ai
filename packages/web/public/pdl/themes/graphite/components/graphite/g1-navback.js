/* 石墨 · 把侧栏叫回来的按钮。
   石墨没有窄栏。侧栏收起（宽屏）或收成抽屉（窄屏）之后，页面上得有一个把它叫回来的入口：默认主题只在对话、新对话、记忆、
   回收站这几页的头上放了「打开列表 / 展开侧栏」，其余页面（作品、设置各页）靠窄栏兜底。这里让每个页头都带上这两个按钮，
   放在页头最前面（标题左边）。默认主题给记忆、回收站放的那一对在页头右端：同一个按钮这页在左、那页在右，
   所以这两页也在最前面加一对，右端那一对在 g2-shell.css 里收掉；页头最前面已经带了的不重复。
   出不出现仍按组件库的规矩：「打开列表」只在侧栏是抽屉时出现，「展开侧栏」只在宽屏、侧栏收起时出现；
   工作台和弹窗里的页头不带（见 g2-shell.css）。 */
'use strict';
function gNavBack() {
  return btn(tc('chatHeader.openList'), { iconOnly: true, icon: 'menu', sm: true, act: 'toggle', cls: 'nav-toggle g-navback', data: ' data-path="s.navOpen"' }) +
    (CS.navHidden ? btn(tc('chatHeader.expandNav'), { iconOnly: true, icon: 'menu', sm: true, act: 'toggle', cls: 'cafe-expand g-navback', data: ' data-path="cs.navHidden"' }) : '');
}
function gNavBackWrap() {
  if (typeof pageHead !== 'function' || pageHead.gNavBack) return;
  const base = pageHead;
  pageHead = function (o) {
    const has = [o.back, o.lead].some(function (part) { return typeof part === 'string' && part.indexOf('nav-toggle') >= 0; });
    return base(has ? o : Object.assign({}, o, { back: gNavBack() + (o.back || '') }));
  };
  pageHead.gNavBack = true;
}
gNavBackWrap();
