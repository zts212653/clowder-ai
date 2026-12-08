/* 石墨 · 基础：叠在系统默认主题上。颜色在 theme.yaml 的 tokens 里，这里只放个人样式各档的取值。
   样式表里的选择器都带 .g-shell（画在 .app 外面的浮层用根节点上的 data-look），比默认主题自己的规则高一档，不用 !important。 */
'use strict';
APP_CLASS.push(function () { return 'g-shell'; });
/* 个人样式里选的还是「内置字体 / 系统字体」「紧凑 / 标准 / 圆润」，只是各自的取值换成石墨的 */
FONT_SETS.bundled = [FONT_SETS.bundled[0], 'Geist, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif', null, '"Geist Mono", ' + SYS_MONO];
RADIUS_SETS.tight[1] = [4, 5, 8, 10]; RADIUS_SETS.normal[1] = [6, 7, 10, 14]; RADIUS_SETS.round[1] = [8, 10, 14, 18];
STYLE_DEFAULT.readSize = '14';
onStart('boot', function () {
  document.documentElement.setAttribute('data-look', 'graphite');
  applyStyle();
});
