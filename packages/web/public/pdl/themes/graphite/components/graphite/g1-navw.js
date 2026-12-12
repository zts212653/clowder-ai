/* 石墨 · 左栏最窄 200。
   宿主给的下限是 160（PdlAppHost 的 navResize.min）。到那么窄，对话标题只剩五六个字，筛选条那一行的按钮也放不下
   （见 g2-shell.css「左栏窄的时候」）。石墨把下限抬到 200：拖动、方向键都停在 200；
   以前在别的主题下拖到过更窄的，读出来按 200 算——只改读出来是多少，不碰存着的值，换回别的主题照原来的宽度。
   靠的东西：宿主交给界面的 chatPort.navResize（width()、min），和界面照它登记的 RESIZERS.nav（一份拷贝，所以两处都改） */
'use strict';
(function () {
  const MIN = 200;
  function floor(r) {
    if (!r || r.gFloor || typeof r.width !== 'function') return;
    const width = r.width;
    r.width = function () { return Math.max(MIN, width()); };
    r.min = Math.max(Number(r.min) || 0, MIN);
    r.gFloor = true;
  }
  function apply() {
    if (typeof chatPort !== 'undefined' && chatPort) floor(chatPort.navResize);
    floor(RESIZERS.nav);
    if (S.navW && S.navW < MIN) {
      S.navW = MIN;
      const app = document.querySelector('.app');
      if (app) app.style.setProperty('--nav-w', MIN + 'px');
    }
  }
  apply();
  onStart('boot', apply);
  onRender(apply);
})();
