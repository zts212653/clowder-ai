/* 石墨 · 键盘焦点环只在用键盘走的时候画。
   默认主题把焦点框全关了，石墨给键盘走到的东西补了一圈（g4-pages.css）。只认 :focus-visible 不够：
   用鼠标点过一个按钮，焦点留在它上面（这时不画圈）；之后只要按下任何键——哪怕只是截图、复制这类快捷键里的 Shift / Command——
   浏览器就当成「在用键盘了」，圈冒出来，像是凭空多了个框。
   这里记住「最近是不是在用键盘挪焦点」（Tab、方向键这几个；在输入框里挪光标不算），记在根节点的 data-g-keys 上，
   画圈的规则多看这一条；鼠标一按下就取消。 */
'use strict';
(function () {
  const root = document.documentElement, MOVE = ['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey || MOVE.indexOf(e.key) < 0) return;
    if (e.key !== 'Tab' && e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
    root.setAttribute('data-g-keys', '');
  }, true);
  document.addEventListener('pointerdown', function () { root.removeAttribute('data-g-keys'); }, true);
})();
