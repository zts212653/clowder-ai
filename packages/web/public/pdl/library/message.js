/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 消息：消息卡片、投递与已读、引用的回复 */
'use strict';
PDL_COMPONENTS.replyUsage = function (p, sc, root) {
  const usage = pv(p.usage, sc, root);
  if (!usage) return '';
  const parts = usage.parts.map(function (part, index) {
    const separator = index ? '<span aria-hidden="true"> · </span>' : '';
    const dot = part.warning ? '<span aria-hidden="true" class="reply-usage-dot"></span>' : '';
    return '<span' + (part.warning ? ' data-tone="warning"' : '') + (part.detail ? ' data-tip="' + h(part.detail) + '"' : '') + '>' + separator + dot + h(part.text) + '</span>';
  });
  const summary = '<span data-reply-usage-summary>' + parts.join('') + '</span>';
  const details = usage.parts.filter(function (part) { return part.detail; }).map(function (part) { return '<li>' + h(part.detail) + '</li>'; });
  if (usage.session) details.push('<li>session ' + h(usage.session) + '…</li>');
  if (usage.response) details.push('<li data-served-response-id="' + h(usage.response) + '">response ' + h(usage.response) + '</li>');
  const key = 'reply-usage:' + encodeURIComponent(pv(p.mid, sc, root)).replace(/\./g, '%2E');
  const body = details.length ? foldSection(key, summary, '<ul>' + details.join('') + '</ul>') : summary;
  return '<div data-reply-usage>' + body + '</div>';
};
PDL_COMPONENTS.contextBriefing = function (p, sc, root) {
  const b = pv(p.briefing, sc, root);
  if (!b) return '';
  const key = 'context-briefing:' + encodeURIComponent(pv(p.mid, sc, root)).replace(/\./g, '%2E');
  const heading = '上下文交接 · ' + (b.receiver ? '给 ' + h(b.receiver) : '接收猫：未记录');
  let from = b.display ? '交接来源未记录' : '旧卡交接记录见详情';
  if (b.inputs) from = b.inputs.length ? Array.from(new Set(b.inputs.map(function (item) { return item.time; }))).join(' · ') : '本轮输入来源未记录';
  else if (b.handoff) from = b.handoff.from + ' · ' + b.handoff.time + ' 交接';
  const warning = b.warning ? ' <span class="faint">· 之前有“别动”指令</span>' : '';
  const open = !!S.folds[key];
  const title = '<span class="briefing-summary"><b>' + heading + '</b><span>' +
    h(open && b.excerpt ? b.excerpt : b.summary) + '</span><span class="faint">' + h(from) + warning + '</span></span>';
  return '<div data-context-receipt>' + foldSection(key, title, open ? contextBriefingDetails(b) : '') + '</div>';
};
function contextBriefingDetails(b) {
  const rows = [], diagnostics = b.diagnostics.map(function (field) { return [field.label, monoText(field.value)]; });
  if (b.display) {
    if (b.inputs) {
      b.inputs.forEach(function (input) {
        const locator = input.sourceThreadId ? '<br>' + monoText(input.sourceThreadId + (input.sourceMessageId ? '#' + input.sourceMessageId : '')) : '';
        rows.push(['输入', h(input.from + ' · ' + input.time) + '<br>' + monoText(input.fromMessageId) + locator]);
      });
    } else {
      rows.push(['交接', b.handoff ? h(b.handoff.from + ' → ' + (b.receiver || '接收猫未记录') + ' · ' + b.handoff.time) : '未记录交接来源']);
    }
    const label = b.inputs ? '工作材料' : '真相源';
    b.display.sources.forEach(function (source, index) {
      rows.push([index === 0 ? label : '依据', h(source.label + ' [' + source.type + ']') + '<br>' + monoText(source.ref)]);
    });
    if (!b.display.sources.length) rows.push([label, '尚未关联到明确依据']);
    diagnostics.push(['会话', monoText(b.display.threadId)]);
  } else {
    b.navigation.forEach(function (field) { rows.push([field.label, h(field.value)]); });
  }
  rows.push(['覆盖', h(b.coverage || '未记录')]);
  const markdown = function (value) { return value ? '<div class="markdown-content">' + mdHtml(value) + '</div>' : ''; };
  const explanation = b.explainDiagnostics ? '<p>cold 是上下文模式原码，不等于没有历史；T0/T1/T2 是证据来源等级，不表示任务完成。</p>' : '';
  const old = b.display ? '' : '<p>原始标题：' + h(b.title) + '</p>' +
    (b.coverageDetails ? '<p>覆盖记录：' + h(b.coverageDetails) + '</p>' : '') + markdown(b.bodyMarkdown);
  return '<section aria-label="' + (b.inputs ? '输入与依据' : '交接与依据') + '">' +
    kvGrid(rows) + markdown(b.display && b.display.detailsMarkdown) +
    '</section><section aria-label="诊断"><b>诊断 <span class="faint">仅供核对</span></b>' +
    kvGrid(diagnostics) + explanation + old + '</section>';
}
/* 这一轮写的记忆（You 11-27 定的方案 A）：回复下面一行安静的小字，点开就地列出每一条回执（行模板 memory.receipt）。
   开合记在 S.folds[key]（和 disclosure 同一份）；回执上还留着的失败一律亮红点：同一请求重试会改写它自己的回执，
   留在屏上的失败没法确认已经补上。数字在回执里就有，页名读到以后才出现。 */
PDL_COMPONENTS.memoFold = function (p, sc, root) {
  const f = pv(p.from, sc, root);
  if (!f || !f.key) return '';
  const parts = [];
  if (f.written) parts.push('<span data-memo-fold-count>' + h(tc('memoryGroup.fold.written', f.written)) + '</span>');
  if (f.page) parts.push('<span data-memo-fold-page>' + h(f.page) + '</span>');
  if (f.more) parts.push('<span>' + h(tc('memoryGroup.fold.more', f.more)) + '</span>');
  if (f.failed)
    parts.push('<span><span class="dot" data-tone="danger"></span> ' + h(tc(f.written ? 'memoryGroup.fold.failed' : 'memoryGroup.fold.failedOnly', f.failed)) + '</span>');
  const summary = '<span data-memo-fold-summary>' + icon('memory', 13) + parts.join('<span aria-hidden="true">·</span>') + '</span>';
  const note = f.load === 'loading' ? '<p>' + h(tc('memoryGroup.fold.reading')) + '</p>'
    : f.load === 'error' ? pvBlocks([{ type: 'notice', tone: 'warn', text: 't:memoryGroup.unreadable' }], f, root) : '';
  const list = pvBlocks([{ type: 'list', id: '@key', from: '@rows', row: 'memory.receipt', optional: true }], f, root);
  return '<div data-memo-fold>' + foldSection(f.key, summary, note + list, { sub: '' }) + '</div>';
};

function msgDelivery(list, dir) {
  if (!list || !list.length) return '';
  const people = list.filter(function (d) { return !d.thread; }), threads = list.filter(function (d) { return d.thread; });
  return '<div class="msg-deliv' + (dir === 'left' ? ' end' : '') + '" aria-label="' + h(tc('delivery.label')) + '">' +
    /* 投递头像的执行状态由应用随投递数据给出（live）：组件只按它闪 / 停 */
    capStack(people.map(function (d) { const st = tcOr('delivery.' + d.state, 'delivery.delivered'), c = capWho(d, st, d.state); if (d.detail) c.tip += ' · ' + d.detail; if (d.open) { c.act = d.open.act; c.data = argAttrs(d.open.args); } return c; }), { dir: dir, label: tc('delivery.members') }) +
    '</div>';
}
/* 接收提示（B 的回复里，显示 A 的头像）：已收到 A · 时间 / 已读 A · 时间；悬停保留收到的正文，点一下跳到 A 的那条消息 */
/* 接收状态的字在文案包 delivery 里（received / read） */
function msgRecv(list) {
  if (!list || !list.length) return '';
  const people = list.filter(function (r) { return !r.thread; }), threads = list.filter(function (r) { return r.thread; });
  return '<span class="msg-recv">' + capStack(people.map(function (r) {
    const st = tc('delivery.' + (r.state === 'read' ? 'read' : 'received')), c = capWho(r, st, 'recv ' + r.state);
    return Object.assign(c, { act: 'msgJump', data: ' data-mid="' + h(r.mid || '') + '"', body: c.body + (r.excerpt ? '<span class="cap-ex">' + h(r.excerpt) + '</span>' : '') });
  }), { label: tc('delivery.received') }) + threads.map(function (r) { return capThread(r, 'right', tc('delivery.from')); }).join('') + '</span>';
}
/* 回复引用（一个组件）：这条消息回应的是哪一条。你引用成员的消息、成员回复收到的消息、A2A 里 B 回应 A 的通知，都是同一个含义、同一个组件：
   回头箭头图标 + 头像（共用头像组件，文字行高）+ 名字：内容。紧凑宽度（最多约 24em，且不超过作者行的 45%），超出省略，从不撑满一行。
   r = { mid, from, text, state: 'received' | 'read', busy, time }：回应的是收到的那条时，接收状态就挂在这个头像上（处理中是扩散圈），不再另画接收胶囊。点了跳到原文 */
function replyRef(r) {
  if (!r) return '';
  if (typeof r.time === 'number') r = Object.assign({}, r, { time: FORMATS.hm(r.time) });
  const st = r.state ? tc('delivery.' + (r.state === 'read' ? 'read' : 'received')) : '', name = r.from ? who(r.from, 'text') : '';
  const inner = icon('jump', 13) + (r.from ? whoAva(r.from, { size: 'xs', tip: false }) + '<b class="reply-n">' + h(tc('reply.name', name)) + '</b>' : '') + '<span class="reply-t">' + h(r.text) + '</span>';
  const tip = (r.mid ? tc('reply.jump') : '') + (st ? (r.mid ? ' · ' : '') + (name ? name + ' ' : '') + st + (r.time ? ' ' + r.time : '') : '');
  return r.mid ? '<button type="button" class="reply-ref' + (r.state ? ' ' + r.state : '') + '" data-act="msgJump" data-mid="' + h(r.mid) + '" data-tip="' + h(tip) + '">' + inner + '</button>' : '<span class="reply-ref">' + inner + '</span>';
}
function msgFrame(o) {
  const n = o.notes || {}, note = function (k) { return n[k] ? ' data-note="' + n[k] + '"' : ''; };
  if (o.frame === 'day') return '<div class="day">' + h(o.text) + '</div>';
  if (o.frame === 'bare') return o.body;
  /* 发送者：成员、你、插件、系统同一个 from 结构（没有 from 时用 who） */
  const m = o.side === 'right' ? null : o.from || o.who || null, w = m ? whoInfo(m, o.source) : null;   /* 右边只会是你：不画自己的头像和名字 */
  /* 作者行的头部：名字（成员带 @handle）· 标签（悄悄话、引导）· 时间，都在同一行；你的消息不画自己的头像和名字 */
  const tags = (o.tags || []).map(function (t) { return '<span class="cafe-tagt">' + (t.icon ? icon(t.icon, 12) : '') + (t.parts != null ? t.parts : h(t.text)) + '</span>'; }).join('');
  const head = w || tags || o.time ? '<div class="msg-head"' + note('head') + '>' + (w ? '<b class="msg-name"' + whoHover(w, 'author') + '>' + h(w.name) + '</b>' + (w.handle ? '<span class="h">' + h(w.handle) + '</span>' : '') : '') + tags + (o.time ? '<span class="time num">' + h(o.time + (o.receivedAt && o.receivedAt !== o.time ? tc('message.receivedAt', o.receivedAt) : '')) + '</span>' : '') + '</div>' : '';
  const right = o.side === 'right', isMsg = o.frame === 'msg';
  const open = '<div class="cafe-m' + (o.emph || (o.mid && landed(o.mid)) ? ' emph' : '') + (o.picking ? ' picking' : '') + '" data-mid="' + (o.running ? 'typing' : h(o.mid)) + '"' + (o.running && o.mid ? ' data-run="' + h(o.mid) + '"' : '') + (o.also && o.also.length ? ' data-also="' + h(o.also.join(' ')) + '"' : '') + '>' + (o.picking && isMsg && !o.running ? cafeCheck(o.picked === 'mixed' ? 'mixed' : !!o.picked, '<span class="sr">' + h(tc('message.select')) + '</span>', 'cafePick', ' data-mid="' + h(o.mid) + '"') : '') + '<div class="cafe-m-in">';
  if (o.frame === 'plain') return open + o.body + '</div></div>';
  if (o.frame === 'line') return open + '<div class="cafe-sysc">' + icon(o.icon || 'info', 14) + '<div class="grow">' + (o.title ? '<b>' + h(o.title) + '</b>' : '') + o.body + '</div>' + (o.time ? '<span class="faint num vw-12">' + h(o.time) + '</span>' : '') + '</div></div></div>';
  /* 消息（一个模板）：你、成员、插件、系统、定时任务都一样——作者行（头像 · 名字 · 时间 + 接收胶囊 + 引用）→ 标签 / 引用的上下文 → 正文 → 卡片下方（执行记录、补充消息）→ 投递胶囊 → 工具条。
     只有两处不同：side（你的在右、别人的在左，作者行、胶囊展开方向、工具条位置都按这一侧镜像；展开时头像在贴住的那一端，文字本身不镜像）
     和 surface（bubble 气泡 | bar 左竖线 | none 正文块自己就是卡片）。其余部分有数据才画。 */
  const surface = o.surface || 'bar';
  const chips = function (l) { return l && l.length ? '<div class="chips">' + l.map(function (c) { return chipHtml({ icon: c.icon, kind: c.kind ? h(c.kind) : '', label: h(c.label) }); }).join('') + '</div>' : ''; };
  const body = surface === 'none' || !o.body ? o.body || '' : '<div class="' + (surface === 'bubble' ? 'bubble' : 'cat-bubble') + (o.running ? ' msg-body typing' : '') + '">' + o.body + '</div>';   /* 还没有正文（正在回复、还没出第一个字）：不画空的正文块，只剩作者行 + 那一行 */
  return open + '<div class="msg ' + (right ? 'user-msg' : 'cat') + '" data-side="' + (right ? 'right' : 'left') + '" data-surface="' + surface + '"' + (o.jump ? ' data-act="msgJump" data-mid="' + h(o.jump.mid) + '" data-t="' + h(o.jump.thread) + '" data-tip="' + h(o.jump.tip || tc('message.jumpSource')) + '"' : '') + ' style="' + whoVar(m, o.source) + (right ? whoMeBubble() : '') + '">' +
    '<div class="author-row">' + (m ? whoAva(m, { size: 'l', click: !right, source: o.source, turn: o.mid || '', place: 'author' }) : '') + head + msgRecv(o.recv) + replyRef(o.quote) + '</div>' + (o.chips || []).map(chips).join('') +
    body + (o.below || '') + msgDelivery(o.delivery, right ? 'left' : 'right') + (o.acts || '') + '</div></div></div>';
}
/* ───────── 目录登记：这个文件里的组件 ───────── */
Object.assign(LIB_CATALOG, {
  msgAuthor: { g: 'message', via: ['prop:frame'], ex: function (s) { return msgFrame({ frame: 'msg', side: 'left', surface: 'bar', who: s.author.who, time: s.author.time, quote: s.reply, body: '<div class="msg-body">' + h(s.sub) + '</div>' }); } },
  replyRef: { g: 'message', inline: true, via: ['type:reply', 'prop:quote'], ex: function (s) { return replyRef(s.reply); } },
  msgDelivery: { g: 'message', inline: true, via: ['prop:delivery'], ex: function (s) { return msgDelivery(s.delivery, 'left'); } },
  msgRecv: { g: 'message', inline: true, via: ['prop:recv'], ex: function (s) { return msgRecv(s.recv.map(function (r) { return Object.assign({ excerpt: s.sub }, r); })); } }
});
