/* 石墨 · 侧栏的对话默认按项目分；没有项目的那一组叫「无项目」，排在各项目后面。

   一、默认按项目分。对话列表有五种看法（置顶 / 最近 / 项目 / 系统 / 收藏），切换在筛选条的第一个下拉里，选过的记在本机（sidebar-group-mode）。
   宿主的初始值是「最近」：所有对话排成一列，系统自己开的对话也混在里面。石墨是照按项目分的侧栏设计的
   （分组的样子见 g2-shell.css，悬停才出的部分见 g9-reveal.css），所以还没选过的时候按项目分。
   只改这一次打开时的初始值，不往本机写：选过任何一种（包括「最近」）都照选的来；换回别的主题还是宿主的初始值

   二、没有项目的那一组。按项目分时，不属于任何项目的对话（项目路径是 default）也成一组。宿主给它的名字用的是
   「未命名分组」那一条文案，石墨把那条留空了（没起名的对话组只画一个图标），这一组的标题就只剩一个图标；
   它又和各项目一起按最近的对话排先后，常常排在最上面，列表顶上像空了一块。这里在宿主算好的数据上改两处：
   没有名字时叫「无项目」（文案 graphite.sidebar.noProject）；排到各项目的后面——它不是项目，不跟项目排先后。
   在本机给它改过名的照改的名字，固定过的留在宿主排的位置。不改原对象：有变化的那一层复制一份再改 */
'use strict';
onStart('boot', function () {
  if (store.get('sidebar-group-mode', null) === null && CS.group === 'recent') CS.group = 'project';
});

/* 宿主的侧栏脚本可能比这个文件晚就绪，启动时再接一次；接过的不重复接 */
function gLooseWrap() {
  const base = VM.navThreads;
  if (typeof base !== 'function' || base.gLoose) return;
  VM.navThreads = function () {
    const model = base.apply(this, arguments), list = model && model.sections;
    const at = Array.isArray(list) ? list.findIndex(function (s) { return s && s.key === 'proj:default' && s.head; }) : -1;
    if (at < 0) return model;
    const loose = Object.assign({}, list[at], { head: Object.assign({}, list[at].head, { name: list[at].head.name || tc('graphite.sidebar.noProject') }) });
    const before = list.slice(0, at), after = list.slice(at + 1);
    return Object.assign({}, model, { sections: loose.head.fixed ? before.concat([loose], after) : before.concat(after, [loose]) });
  };
  VM.navThreads.gLoose = true;
}
gLooseWrap();
onStart('boot', gLooseWrap);
