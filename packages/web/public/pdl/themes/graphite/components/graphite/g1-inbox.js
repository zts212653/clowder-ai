/* 石墨 · 待办是一整页。
   默认主题里待办是贴着窄栏的浮层，换对话、换页面时它都留着。石墨把它铺在主区上（theme.yaml 的 popups.inbox，样子见 g2-shell.css），
   这时去了别的地方它得让开，不然新的那一页被它盖着：登记在引擎「换地方时收起弹出来的东西」的钩子里。
   在待办里点筛选、开「查看日程」、开菜单都不算换地方，它留着。
   工作台展开为整页时它怎么铺、怎么让，见 g1-wide.js */
'use strict';
NAV_RESET.push(function () { S.inboxOpen = false; });
