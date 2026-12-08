/* 石墨 · 额度叫「猫粮」
   走文案包的说法在 i18n/zh/graphite.json 里改；小节标题写在视图里的，由 derive-graphite.mjs 抄一份改掉。
   剩下几句是默认主题的脚本拼出来的（「实时额度 · 2 组偏紧」这类），不走文案包：这里在它算好的数据上把说法换掉。
   只动中文界面；默认主题以后把这几句挪进文案包，这个文件就可以删。 */
'use strict';

function gCatFood(value, depth) {
  if (typeof value === 'string') return value.indexOf('额度') < 0 ? value : value.replace(/实时额度|额度池|额度/g, '猫粮');
  if (!value || typeof value !== 'object' || depth > 8) return value;
  Object.keys(value).forEach(function (key) {
    const item = value[key];
    if (typeof item === 'string' || (item && typeof item === 'object')) value[key] = gCatFood(item, depth + 1);
  });
  return value;
}
/* 默认主题的脚本可能比这个文件晚就绪，启动时再接一次；接过的不重复接 */
function gCatFoodWrap() {
  ['ynOpsQuota', 'ynTeamLedger'].forEach(function (name) {
    const base = VM[name];
    if (typeof base !== 'function' || base.gCatFood) return;
    VM[name] = function () {
      const model = base.apply(this, arguments);
      return i18nLang() === 'zh' ? gCatFood(model, 0) : model;
    };
    VM[name].gCatFood = true;
  });
}
gCatFoodWrap();
onStart('boot', gCatFoodWrap);
