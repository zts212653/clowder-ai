/* 石墨 · 侧栏的对话默认按项目分。
   对话列表有五种看法（置顶 / 最近 / 项目 / 系统 / 收藏），切换在筛选条的第一个下拉里，选过的记在本机（sidebar-group-mode）。
   宿主的初始值是「最近」：所有对话排成一列，系统自己开的对话也混在里面。石墨是照按项目分的侧栏设计的
   （分组的样子见 g2-shell.css，悬停才出的部分见 g9-reveal.css），所以还没选过的时候按项目分。
   只改这一次打开时的初始值，不往本机写：选过任何一种（包括「最近」）都照选的来；换回别的主题还是宿主的初始值 */
'use strict';
onStart('boot', function () {
  if (store.get('sidebar-group-mode', null) === null && CS.group === 'recent') CS.group = 'project';
});
