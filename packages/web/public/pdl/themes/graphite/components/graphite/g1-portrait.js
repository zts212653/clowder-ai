/* 石墨 · 照片头像：随产品发的卡通头像（/avatars/ 下那些）在石墨里按品种换成照片，八个品种各一张。
   你自己上传的头像（/uploads/…）和别的地址不动；认不出品种的自带图（default、keeper）也不动。
   照片是主题包的素材 portrait.<猫>（256 见方），自定义主题可以换掉其中任何一张。 */
'use strict';

/* 自带头像的文件名（相对 /avatars/，不带 .png）属于哪只猫。品种以 cat-template.json 和 avatars/family/catalog.json 为准；
   同一品种的各个型号、各种画法（kawaii、盒子、鱼缸）都是同一只猫 */
const G_PORTRAIT_OF = Object.create(null);
(function (table) {
  Object.keys(table).forEach(function (cat) { table[cat].split(' ').forEach(function (name) { G_PORTRAIT_OF[name] = cat; }); });
})({
  xian: 'opus sonnet opus-45 opus-47 claude-fable-5 opus-kawaii family/opus family/opus5 family/opus55 family/opus-45 family/opus-47 family/fable-5 family/sonnet',
  yan: 'codex gpt52 gpt-pro codex_box codex_iquid codex-kawaii sliced-finial/codex_box family/codex family/codex-sol family/codex6-sol family/codex61-sol family/codex-luna family/codex6-luna family/codex-astra family/codex-terra family/gpt-pro family/spark',
  shuo: 'gemini gemini25 gemini-kawaii family/gemini family/gemini25 family/gemini38',
  mo: 'kimi family/kimi',
  jing: 'family/dsh',
  li: 'glm52 family/glm52',
  ban: 'antigravity antig-opus sliced-finial/antigravity_cyber family/antigravity family/antig-opus',
  jin: 'opencode family/opencode',
});

/* 一个头像地址对应的照片地址；不是自带头像、或者这张照片不在主题里，就原样返回 */
function gStockPortrait(src) {
  const m = typeof src === 'string' ? /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/avatars\/([^?#]+)\.png(?:[?#].*)?$/i.exec(src) : null;
  const cat = m ? G_PORTRAIT_OF[m[1]] : undefined;
  return (cat && asset('portrait.' + cat)) || src;
}

/* 成员的头像都从身份信息（whoInfo）取：消息、侧栏、选成员、名片、成员表单画的是同一份。在这一处换，各处就一致 */
const G_WHO_INFO = whoInfo;
whoInfo = function (x, source) {
  const w = G_WHO_INFO(x, source);
  if (w && w.kind === 'member' && w.img) w.img = gStockPortrait(w.img);
  return w;
};
