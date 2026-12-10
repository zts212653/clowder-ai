/* 石墨 · 侧栏底下是这个家：站着一排猫，行尾是进设置的齿轮。
   猫：这个家里有谁，谁正在跑（头像外面那一圈，和别处的头像一起变），点一下去这只猫的成员页。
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
  const base = navShell;
  let shown = '';
  navShell = function (o) {
    if (o.scrollId !== 'cafe-nav-scroll') return base(o);
    const cats = WHO_DATA.members().map(function (m) { return whoAva({ kind: 'member', id: m.id }, { size: 's', click: true, tip: m.name }); }).join('');
    const gear = btn(tc('ext.settings'), { iconOnly: true, icon: 'gear', sm: true, act: 'open', data: ' data-ref="settings"' });
    const now = typeof pluginEntriesStatus === 'function' ? pluginEntriesStatus() : '';
    if (now) shown = now;
    const note = '<div class="g-note"' + (now ? ' data-on' : ' aria-hidden="true"') + '>' + shown + '</div>';
    return base(Object.assign({}, o, { foot: note + '<span class="stack g-crew">' + cats + '</span>' + gear }));
  };
})();
