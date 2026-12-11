/* 石墨 · 从设置回来，回到进去之前的那个对话。
   设置侧栏的第一行是往回走的那一行。默认主题里设置各页的地址在站点根上，进去就把当前对话放下了，
   出来落在新对话页；石墨里这一行的意思是「回到刚才」：进设置之前开着哪个对话，出来还是它。
   之前不在对话里（新对话、作品），照默认的走：回到那个空间最后停的那一页。
   记忆在石墨里也是设置的一页（g1-memory.js）：从对话跳去看一条记忆，同样从这一行回到那个对话。 */
'use strict';
let gReturnThread = '';
onRender(function () {
  if (S.route === 'chat') gReturnThread = S.thread && S.thread !== 'default' ? S.thread : '';
  else if (routeSpace(S.route) !== 'settings') gReturnThread = '';
});
A.gReturn = function () {
  if (gReturnThread && typeof A.thread === 'function') return A.thread({ id: gReturnThread });
  return spaceOpen('cafe');
};
