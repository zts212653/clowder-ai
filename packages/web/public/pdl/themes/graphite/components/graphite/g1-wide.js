/* 石墨 · 工作台展开为整页时的规矩。
   展开的工作台盖在主区上（宿主把主区的层留着、只是不画）。盖着的时候——
   1. 声明「铺在主区里」的弹层（待办那一整页、看图的弹层）改铺在整个工作台上：样式里做的（g2-shell.css），这里不管。
   2. 主区换了地方（去了另一条对话、新对话、全部作品……），工作台收回窄栏：不然换过去的那一页被它盖着，点了像没反应。
      工作台里面换页（首页 → 管理工具）不算换地方；去设置那种没有工作台的整页再回到原处也不算（回来还是展开的）；
      刚打开页面、状态还在落定的时候也不算（要有过一次操作才算）。
   3. 待办开着的时候把工作台展开，待办收起：这时要看的是工作台，不收的话它被待办整个盖住。 */
'use strict';
(function () {
  let place = null, wide = false, armed = false;
  ['pointerdown', 'keydown'].forEach(function (t) { document.addEventListener(t, function () { armed = true; }, true); });
  /* 主区现在停在哪：最上面那一层是什么；是对话的话，是哪一条（对话还没落定时不算一个地方） */
  function where() {
    const s = navStack(ctPages()), top = s[s.length - 1], f = top ? top.f : '';
    if (!f || (f === 'chat' && !S.thread)) return null;
    return f + '|' + (f === 'chat' ? S.thread : '');
  }
  onRender(function () {
    if (!document.querySelector('.split')) return;   /* 这一页没有工作台（设置）：不记，回到原处时一切照旧 */
    const now = where(), w = !!document.querySelector('.split.wide');
    let fix = '';
    if (now !== null) {
      if (w && armed && place !== null && now !== place) fix = 'narrow';
      place = now;
    }
    if (!fix && w && !wide && S.inboxOpen) fix = 'inbox';
    wide = w;
    /* 状态放到这一轮画完之后再改：引擎拿「上一轮画完时的状态」和现在比，变了才画；在这个钩子里直接改，会被记成画完时就是这样，下一轮什么都不画 */
    if (fix) queueMicrotask(function () { if (fix === 'narrow') S.panelWide = false; else S.inboxOpen = false; render(true); });
  });
})();
