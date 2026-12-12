/* 石墨 · 猫碗：每只猫的猫粮还剩多少。
   画在两处：侧栏底被指到的那只猫外面长出来的一圈（g1-crew.js 画，样式在 g5-bowl.css），和成员名片里的几行
   （悬停猫头像出的那张，默认主题的 member.card；推导脚本在它的按钮上面加了这里的组件 gBowl）。
   读数是宿主的。猫用哪个账号、那个账号各个周期还剩多少，走账号页的视图模型 VM.accounts（和「设置 › 账号」是同一份，
   带读数的时间和读不到的原因）；账号页里正搜着别的字、那一行被筛掉时，退回 VM.memberQuota（工作台「执行」用的那个，只有各周期的余量）。
   一圈画的是最紧的那个周期。已经过了重置时间的周期不算；AGY 只看 Gemini 那一池——和宿主算额度条用的是同一条规矩。
   读数不会自己变新，这里只替 Codex 的账号去重查：它查的是官方的只读用量接口（A.accQuota，就是账号页的「查询」）。
   两个时机：名片打开时读数已经旧了；这只猫刚跑完一轮。同一个账号各有间隔，上次读数说要续期、要登录的不查（再查一次会去续期）。
   Claude 的查询要真的各跑一次 Haiku 和 Fable，会吃猫粮；AGY、Kimi 的查询没核实过。这几种都不替人查：
   名片上写读数是多久以前的，旁边一个刷新，人点了才查。
   没有读数也是常态，不是出错：宿主把 Claude 的读数和当时那份登录令牌绑在一起，令牌自己刷新一次（几个小时一回），
   旧读数就不再给了，直到这只猫下次回话顺带带回一份、或者有人点一次查询。这时名片里只留标题和那个刷新，圈画成一圈点。 */
'use strict';
const G_BOWL = { asked: {}, running: {} };
const G_BOWL_OLD = 600000;   /* 读数过了 10 分钟算旧（宿主判 Claude 读数过期是同一个数），也是悬停重查的间隔 */
const G_BOWL_RAN = 120000;   /* 跑完一轮后的重查：同一个账号两分钟里只查一次 */
const G_BOWL_FAIL = ['renewal_required', 'signin_required', 'service_unreachable', 'owner_unknown'];
function gBowlNow() { return typeof ioNow === 'function' ? ioNow() : Date.now(); }
function gBowlGone(x, now) { return x.resetAt != null && x.resetAt <= now; }
/* 这只猫用的账号在账号页里的那一行。同一个登录有几个来源时，账号页把它们收成一组（sources） */
function gBowlRow(id) {
  let vm = null;
  try { vm = typeof VM.accounts === 'function' ? VM.accounts() : null; } catch (e) { vm = null; }
  const items = (vm && vm.login && vm.login.items) || [];
  for (let i = 0; i < items.length; i++) {
    const rows = items[i].sources || [items[i]];
    for (let j = 0; j < rows.length; j++) if ((rows[j].users || []).some(function (u) { return u.id === id; })) return rows[j];
  }
  return null;
}
function gBowlAgo(at) {
  const m = Math.max(1, Math.round((gBowlNow() - at) / 60000));
  return m < 60 ? tc('graphite.bowl.minutes', m) : m < 1440 ? tc('graphite.bowl.hours', Math.round(m / 60)) : tc('graphite.bowl.days', Math.round(m / 1440));
}
/* left：一圈画多少（没有读数是 null）；rows：名片里的几行；at / old：读数的时间、算不算旧；fail：读不到的原因；row：账号那一行 */
function gBowl(id) {
  const row = gBowlRow(id), now = gBowlNow(), data = row && row.quotaData;
  let q = null;
  if (!data) { try { q = typeof VM.memberQuota === 'function' ? VM.memberQuota(id) : null; } catch (e) { q = null; } }
  const live = ((data && data.items) || (q && q.items) || []).filter(function (x) { return !gBowlGone(x, now); });
  const gemini = live.filter(function (x) { return x.pool === 'agy-gemini'; }), counted = gemini.length ? gemini : live;
  const left = counted.length ? Math.round(Math.min.apply(null, counted.map(function (x) { return x.left; }))) : null;
  const at = data && data.hasAt && isFinite(data.at) ? data.at : null, fail = data ? data.fail || '' : '';
  return {
    left: left, low: left != null && left < 20, out: left === 0,
    rows: live.map(function (x) { return { name: x.window ? tc('accounts.quotaWindow.' + (x.window === 'seven_day_overage_included' ? 'fable' : x.window)) : x.label, left: Math.round(x.left), low: !!x.low, resetAt: x.resetAt }; }),
    at: at, old: at != null && now - at >= G_BOWL_OLD, fail: G_BOWL_FAIL.indexOf(fail) >= 0 ? fail : '', busy: !!(row && row.quotaBusy), row: row,
    none: left == null && !!(row && row.quota),   /* 这个账号能查，但现在没有读数 */
  };
}
/* 替 Codex 的账号重查一次。ran：这只猫刚跑完（读数肯定变了，不看它旧不旧） */
function gBowlAsk(id, ran) {
  const row = gBowlRow(id);
  if (!row || typeof A.accQuota !== 'function' || row.kind !== 'oauth' || row.vendor !== 'openai' || row.agy || row.kimiManagedOAuth) return;
  if (!row.quota || row.quotaBusy || row.quotaIdentityChanged) return;
  const d = row.quotaData, fail = d ? d.fail || '' : '', now = gBowlNow();
  if (fail && fail !== 'stale' && fail !== 'service_unreachable') return;
  const fresh = !!d && !fail && d.hasAt && now - d.at < G_BOWL_OLD && !d.items.some(function (x) { return gBowlGone(x, now); });
  if ((fresh && !ran) || Date.now() - (G_BOWL.asked[row.id] || 0) < (ran ? G_BOWL_RAN : G_BOWL_OLD)) return;
  G_BOWL.asked[row.id] = Date.now();
  Promise.resolve(A.accQuota({ k: row.id })).catch(function () {});
}
/* 侧栏每画一次看一眼：哪只猫从在跑变成了不在跑，等它收尾几秒再去查 */
function gBowlWatch(members) {
  const going = ['pending', 'spawning', 'streaming', 'alive_but_silent', 'suspected_stall'];
  members.forEach(function (m) {
    const on = going.indexOf(WHO_DATA.live ? WHO_DATA.live(m.id) : '') >= 0;
    if (G_BOWL.running[m.id] && !on) setTimeout(function () { gBowlAsk(m.id, true); }, 3000);
    G_BOWL.running[m.id] = on;
  });
}
PDL_COMPONENTS.gBowl = function (p, sc, root) {
  const who = pv(p && p.who, sc, root) || (root && root.who), food = who ? gBowl(who) : null;
  if (!food) return '';
  setTimeout(function () { gBowlAsk(who, false); }, 0);
  if (!food.rows.length && !food.fail && !food.busy && !food.none) return '';
  const note = food.fail ? '<span class="g-bowl-fail">' + h(tc('accounts.quotaFailure.' + food.fail)) + '</span>' : food.old ? '<span>' + h(gBowlAgo(food.at)) + '</span>' : '';
  const again = (note || food.none) && food.row && food.row.quota ? btn(tc('common.refresh'), { iconOnly: true, icon: 'refresh', sm: true, act: 'accQuota', data: ' data-k="' + h(food.row.id) + '"' }) : '';
  return '<div class="g-bowl"><div class="g-bowl-h"><span>' + h(tc('accounts.quota')) + '</span>' + (food.busy ? '<i class="g-bowl-busy"></i>' : note + again) + '</div>' + food.rows.map(function (r) {
    return '<div class="g-bowl-row"' + (r.low ? ' data-low' : '') + (r.resetAt ? ' data-tip="' + h(tc('accounts.quotaResets', FORMATS.stamp(r.resetAt))) + '"' : '') + '><span class="g-bowl-n">' + h(r.name) + '</span><i class="g-bowl-bar"><b style="inline-size:' + r.left + '%"></b></i><span class="g-bowl-v">' + r.left + '%</span></div>';
  }).join('') + '</div>';
};
