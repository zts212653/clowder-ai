/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* Markdown 正文：行内与块的渲染、链接、引用标记、批注 */
'use strict';
function mdUnesc(x) { return String(x).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'); }
function mdRef(ref) { const u = mdUnesc(ref), r = MD_REF.resolve ? MD_REF.resolve(u, mdLinkTarget(u)) : null; return r ? refChip(r) : ''; }   /* 链接的种类由 Markdown 组件认（mdLinkTarget），解析钩子只拿结果 */
function refChip(r) {
  const t = PDL_FRAGS.refChip, act = pv(t.act, r, r);
  return '<button type="button" class="ref-chip"' + toneAttr(pv(t.tone, r, r)) + (act ? ' data-act="' + act + '"' + argAttrs(pvDeep(t.args, r, r)) : ' disabled') + ' data-tip="' + pvText(t.tip, r, r) + '">' + icon(pv(t.icon, r, r), 13) + '<span class="ref-n">' + pvParts(t.name, r, r) + '</span></button>';
}
function mdInline(t) {
  const keep = [], ph = function (x) { keep.push(x); return '\u0000' + (keep.length - 1) + '\u0000'; };
  let s = h(t).replace(/`([^`]+)`/g, function (m, c) { return ph(mdRef(c) || '<code>' + c + '</code>'); });
  s = s.replace(/(^|[^\w$])\$([^\s$](?:[^$]*?[^\s$])?)\$(?![\w$])/g, function (m, p, c) { return p + ph(mdRich('math', mdUnesc(c), true)); });   /* 行内公式 $…$（不跨行；$5 这类价格不是公式：结尾不能紧跟空格或字母） */
  s = mdLinks(s, ph);
  s = s.replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>').replace(/(^|[^\w])__([^_]+?)__(?!\w)/g, '$1<b>$2</b>')
    .replace(/(^|[^\w*])\*(?![\s*])([^*]+?)\*(?![\w*])/g, '$1<i>$2</i>').replace(/(^|[^\w])_(?![\s_])([^_]+?)_(?!\w)/g, '$1<i>$2</i>');
  // GFM 删除线：只认成对的 ~~…~~；单个 / 数字之间的 ~（10~20、600~900）保持原文。
  s = s.replace(/(^|[^~])~~([^~\s](?:[^~]*?[^~\s])?)~~(?!~)/g, '$1<del>$2</del>');
  s = s.replace(/(^|[^\w@])(@[\w\u4e00-\u9fff-]+)/g, function (m, p, hd) { const w = WHO_DATA.handleWho(hd), c = w ? whoInfo(w).color : null; return w ? p + '<span class="mention"' + (c ? ' style="--mention-c:' + c + '"' : '') + '>' + hd + '</span>' : m; });   /* 有效的 @（成员、你、插件）用那个身份的颜色（和作者名同一处取） */
  return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return keep[+i]; });
}
/* 链接 [文字](地址)：地址按括号配对扫描（路径里可以有括号，可以带 :行号）。
   http(s) 在外部打开；thread:id 和控制台自己的对话地址 /thread/id（?message= 带上消息就跳到那条，&block= 再落到消息里的那张卡片）跳到对话；
   file:路径、绝对 / 相对路径（/ ./ ../ ~/ 或带扩展名）打开文件预览；其它保持原文 */
/* file: 地址（file:///G:/…、file://G:/…、#L1-L3）：去掉协议和片段，盘符统一成 /G:/…，行号并进路径末尾的 :1-3。
   原生路径 / 相对路径不经过这里；URI 编码留给 mdHrefTarget 只解一次。 */
function mdFileHref(value) {
  let rest = String(value == null ? '' : value), line = '';
  const fragment = /#L(\d+)(?:-L?(\d+))?$/i.exec(rest);
  if (fragment) {
    line = ':' + fragment[1] + (fragment[2] ? '-' + fragment[2] : '');
    rest = rest.slice(0, fragment.index);
  } else {
    const hash = rest.indexOf('#');
    if (hash >= 0) rest = rest.slice(0, hash);
  }
  const query = rest.indexOf('?');
  if (query >= 0) rest = rest.slice(0, query);
  if (/^\/\/[^/]/.test(rest)) {
    const after = rest.slice(2);
    rest = /^[a-z]:[/\\]/i.test(after) ? '/' + after : '//' + after;   /* 盘符主机 vs UNC 主机 */
  } else {
    rest = rest.replace(/^\/+/, '/');
    if (/^[a-z]:[/\\]/i.test(rest)) rest = '/' + rest;
    else if (!/^\//.test(rest)) rest = '/' + rest;
  }
  return rest + line;
}
function mdLinkTarget(u, markdown = false) {
  const m = /^(file|thread):(.+)$/.exec(u);
  if (m) return { k: m[1], v: m[1] === 'file' ? mdFileHref(m[2]) : m[2] };
  if (/^\/thread\/[^/?#]+\/?([?#]|$)/.test(u)) {
    const a = new URL(u, 'https://pdl.invalid');
    let v;
    try { v = decodeURIComponent(a.pathname.split('/')[2]); } catch { return null; }
    return { k: 'thread', v: v, mid: a.searchParams.get('message') || a.searchParams.get('messageId') || '', block: a.searchParams.get('block') || '' };
  }
  if (/^https?:\/\//.test(u)) return { k: 'url', v: u };
  // A same-origin plugin page (for example a PaaS credential) is a workbench page
  // preview, never a workspace file and never a separate Electron window. It keeps
  // the Host origin and owner session, and the frame can show its real headers.
  if (/^\/api\/plugins\//.test(u)) return { k: 'preview', v: u };
  // Workspace file endpoints carry file coordinates; fileOpenPath resolves them as files.
  if (/^\/api\/workspace\/file\/(?:raw|download)(?:[?#]|$)/.test(u)) return { k: 'file', v: u };
  // Same-origin API/page routes are navigation targets, not workspace files. A plugin
  // card may link to its own generated HTML route (for example a PaaS credential);
  // sending that URL through fileOpen resolves it as a file and always 404s.
  if (/^\/(?:api\/|_next\/|assets\/|workspace-document(?:[/?#]|$))/.test(u)) return { k: 'url', v: u };
  // 仅解析 Markdown 文件链接的行号，解码前保留文件名中的 %23 和查询参数。
  if (markdown && !u.includes('?')) u = u.replace(/#L(\d+)(?:-L?(\d+))?$/i, (_, line, end) => ':' + line + (end ? '-' + end : ''));
  if (/^(\/|\.{1,2}\/|~\/|[a-z]:[/\\])/i.test(u) || /^[^:/\\<>]+(\/[^:/\\<>]+)*\.\w+(:\d+([:-]\d+)?)?$/.test(u)) return { k: 'file', v: u };
  return null;
}

function mdLinkDestination(s, start) {
  if (s.startsWith('&lt;', start)) {
    const end = s.indexOf('&gt;)', start + 4);
    if (end >= 0 && !s.slice(start, end).includes('\n')) return { url: s.slice(start + 4, end), end: end + 5 };
    return null;
  }
  let depth = 1;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === ' ' || c === '\n') break;
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return { url: s.slice(start, i), end: i + 1 };
  }
  return null;
}
function mdHrefTarget(url) {
  const target = mdLinkTarget(mdUnesc(url), true);
  if (target?.k !== 'file') return target;
  // Decode the path once. Query values belong to the URL parser (notably +, %2B and %26).
  try { target.v = target.v.replace(/^[^?]+/, decodeURIComponent); } catch { /* Keep a literal percent sign. */ }
  if (/^\/?[a-z]:[/\\]/i.test(target.v)) target.v = '/' + target.v.replace(/^\//, '').replace(/\\/g, '/');
  return target;
}

function mdLinks(s, ph) {
  let out = '', i = 0;
  while (i < s.length) {
    const a = s.indexOf('[', i); if (a < 0) break;
    const b = s.indexOf('](', a); if (b < 0) break;
    const tx = s.slice(a + 1, b);
    if (tx.indexOf('[') >= 0 || tx.indexOf('\n') >= 0 || !tx) { out += s.slice(i, a + 1); i = a + 1; continue; }
    const destination = mdLinkDestination(s, b + 2), url = destination?.url, j = destination?.end;
    const t = url && mdHrefTarget(url);
    if (!t) { out += s.slice(i, a + 1); i = a + 1; continue; }
    out += s.slice(i, a);
    const chip = mdRef(url); if (chip) { out += ph(chip); i = j; continue; }
    t.v = h(t.v);
    out += t.k === 'url' ? ph('<a class="md-ext" href="' + t.v + '" target="_blank" rel="noopener noreferrer">') + tx + ph('</a>')
      : ph(t.k === 'preview' ? '<button type="button" class="cafe-link" data-act="previewUrl" data-v="' + t.v + '" data-tip="' + t.v + '">' : t.k === 'file' ? '<button type="button" class="cafe-link" data-act="fileOpen" data-v="' + t.v + '" data-tip="' + t.v + '">' : t.mid ? '<button type="button" class="cafe-link mono" data-act="msgJump"' + argAttrs(Object.assign({ t: t.v, mid: t.mid }, t.block ? { block: t.block } : {})) + '>' : '<button type="button" class="cafe-link mono" data-act="thread" data-id="' + t.v + '">') + tx + ph('</button>');
    i = j;
  }
  return out + s.slice(i);
}
/* 块级：front matter、标题、段落、列表（有序 / 无序，行内格式照常）、``` 代码块、表格、引用、分隔线 */
/* 正文里的批注：文字范围和气泡共用一份声明，不改变原来的段落结构。 */
function annotationHtml(html, annotations, markdown) {
  if (!annotations.length) return html;
  const root = document.createElement('div'); root.innerHTML = html;
  annotations.forEach(function (a) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: function (n) { return n.parentElement.closest('button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; } }), nodes = [];
    let n, text = '';
    while ((n = walk.nextNode())) { nodes.push({ node: n, from: text.length, to: text.length + n.length }); text += n.data; }
    const positions = []; let compact = '';
    for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) { positions.push(i); compact += text[i]; }
    const quote = document.createElement('div'); quote.innerHTML = markdown ? mdLite(a.quote) : h(a.quote);
    const needle = quote.textContent.replace(/\s/g, ''), at = compact.indexOf(needle);
    if (at < 0) return;
    const from = positions[at], to = positions[at + needle.length - 1] + 1; let last;
    nodes.forEach(function (s) {
      if (s.to <= from || s.from >= to) return;
      const r = document.createRange(), mark = document.createElement('mark'); mark.className = 'annotation-quote';
      r.setStart(s.node, Math.max(0, from - s.from)); r.setEnd(s.node, Math.min(s.node.length, to - s.from)); r.surroundContents(mark); last = mark;
    });
    last.insertAdjacentHTML('afterend', btn(a.speaking ? tc('frame.speak') : a.label, { iconOnly: true, icon: 'chat', sm: true, cls: 'annotation-mark', data: a.open ? actAttrs(a.open.act, a.open.args) : '' }));
  });
  return root.innerHTML;
}
/* 代码块（一个组件）：正文 + 右上角的一键复制。复制走引擎唯一的 copyText，按钮原地变勾（--hold-copied 后变回），
   深浅主题都读同一组按钮 / 图标 token。保持 <pre> 是正文容器的直接子元素（消息复用按它认节点）。 */
function mdCodeBlock(src, lang) {
  return '<pre style="position:relative"><code>' + (lang ? mdCode(src, lang) : h(src)) + '</code>' +
    '<span class="md-copy-wrap" style="position:absolute;top:var(--sp-xs);right:var(--sp-xs);z-index:1">' +
    btn(tc('common.copy'), { iconOnly: true, icon: 'copy', sm: true, act: 'copyCode', cls: 'md-copy', aria: tc('common.copy'), tip: tc('common.copy') }) +
    '</span></pre>';
}
function mdLite(src, progress) {
  let fm = '', body = String(src == null ? '' : src);
  if (!body.trim()) return '';   /* 没有正文就什么都不画（调用方据此不画空的正文块） */
  const m = !(progress && progress.continuation) && /^---\n([\s\S]*?)\n---\n?/.exec(body);
  const pendingHeader = !(progress && progress.continuation) && /^---\n/.test(body) && !m;
  if (m) { fm = '<pre class="cap-fm mono">' + h(m[1]) + '</pre>'; body = body.slice(m[0].length); }
  const out = []; let list = null, ord = false, code = null, table = null, math = null, quote = false, offset = m ? m[0].length : 0;
  const seal = function (end) { if (progress && !pendingHeader) { progress.safe = end; progress.count = out.length; } };
  if (m && m[0].endsWith('\n')) seal(offset);
  const flush = function () {
    if (list) { out.push((ord ? '<ol>' : '<ul>') + list.join('') + (ord ? '</ol>' : '</ul>')); list = null; }
    if (table) { const cells = function (r) { return r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); }); }, rows = table.filter(function (r) { return !/^\s*\|?\s*:?-{2,}/.test(r); });
      if (rows.length) {
        out.push('<table><thead><tr>' + cells(rows[0]).map(function (c) { return '<th>' + mdInline(c) + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.slice(1).map(function (r) { return '<tr>' + cells(r).map(function (c) { return '<td>' + mdInline(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>');
      } else table.forEach(function (r) { out.push('<p>' + mdInline(r) + '</p>'); });
      table = null;
    }
  };
  const lines = body.split('\n');
  lines.forEach(function (line, index) {
    const start = offset, ended = index < lines.length - 1;
    offset += line.length + (ended ? 1 : 0);
    if (math) { if (/^\s*\$\$\s*$/.test(line)) { out.push(mdRich('math', math.join('\n'))); math = null; if (ended) seal(offset); } else math.push(line); return; }
    if (code) { if (/^\s*```/.test(line)) { out.push(code.lang === 'mermaid' ? mdRich('mermaid', code.join('\n')) : mdCodeBlock(code.join('\n'), code.lang)); code = null; if (ended) seal(offset); } else code.push(line); return; }
    if (/^\s*```/.test(line)) { flush(); code = []; code.lang = line.replace(/^\s*```/, '').trim(); return; }
    if (/^\s*\$\$\s*$/.test(line)) { flush(); math = []; return; }   /* 块公式：$$ 单独成行开始、结束 */
    if (/^\s*\|.*\|\s*$/.test(line)) { if (list) { const t = table; table = null; flush(); table = t; } table = table || []; table.push(line); return; }
    const li = /^\s*(-|\*|\d+\.) (.*)$/.exec(line);
    if (li) { if (table) flush(); const o = /\d/.test(li[1]); if (list && o !== ord) flush(); ord = o; list = list || []; list.push('<li>' + mdInline(li[2]) + '</li>'); return; }
    const closing = list || table || quote;
    flush();
    if (closing && ended && !/^\s*> ?/.test(line)) seal(start);
    quote = /^\s*> ?/.test(line);
    if (/^#{1,6} /.test(line)) out.push('<h4>' + mdInline(line.replace(/^#+ /, '')) + '</h4>');
    else if (/^\s*> ?/.test(line)) out.push('<blockquote>' + mdInline(line.replace(/^\s*> ?/, '')) + '</blockquote>');
    else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) out.push('<div class="divider" role="separator"></div>');
    else if (line.trim()) out.push('<p>' + mdInline(line) + '</p>');
    if (ended && !quote) seal(offset);
  });
  if (code) out.push(mdCodeBlock(code.join('\n')));
  if (math) out.push(mdRich('math', math.join('\n')));
  flush();
  return fm + '<div class="md">' + out.join('') + '</div>';
}

/* 正文的源数据只在交接时放进惰性 template，进树后成为元素属性，不塞进 HTML 属性。
   壳的生成不解析 Markdown；正文使用当前主题的渲染器，默认解析器可留用已完成的段落。 */
function mdBody(text, annotations, paras, clamp, cls) {
  const data = { text: String(text || ''), annotations: annotations || [], paras: paras || [] };
  const classes = (cls == null ? 'prose vw-md' : cls) + (clamp ? ' clamp' : '');
  return '<div' + (classes.trim() ? ' class="' + classes.trim() + '"' : '') + ' data-own="markdown"><template>' + h(JSON.stringify(data)) + '</template></div>';
}
function mdPlain(text) { return htmlText(mdLite(text)); }
function mdCut(text, max) { const chars = Array.from(text); return max && chars.length > max ? chars.slice(0, max).join('') + '…' : text; }
/* 提示沿用引擎的一个延时入口；源数据直到真正显示时才从 template 移到元素上。 */
const MD_TIP_TEXT = ENGINE_PARTS.tipText;
function mdTipText(el) {
  const payload = el.querySelector(':scope > template[data-tip-summary]'), previous = el.tipSummary;
  if (!payload && !el.hasAttribute('data-tip-summary')) { delete el.tipSummary; return MD_TIP_TEXT(el); }
  const data = payload ? JSON.parse(payload.content.textContent) : previous;
  if (!data) return MD_TIP_TEXT(el);
  if (payload) {
    payload.remove();
    el.setAttribute('data-tip-summary', '');
    if (previous && previous.text === data.text && previous.markdown === data.markdown) data.plain = previous.plain;
    el.tipSummary = data;
  }
  if (data.plain === undefined) data.plain = data.markdown ? mdPlain(data.text) : data.text;
  return data.prefix + mdCut(data.plain, data.max);
}
ENGINE_PARTS.tipText = mdTipText;
/* 摘要是同一个组件的纯文本角色：只持有源文本和上一次的字，不保留解析 DOM。 */
function mdSummary(text, markdown, max) {
  return '<span data-own="markdown"><template>' + h(JSON.stringify({ text: String(text || ''), summary: true, markdown: !!markdown, max: max || 0 })) + '</template></span>';
}
function mdData(node) {
  const payload = node.querySelector(':scope > template');
  if (payload) { node.markdown = JSON.parse(payload.content.textContent); payload.remove(); }
  return node.markdown;
}
function mdUpdate(live, next) {
  const data = mdData(next), was = live.markdownState;
  if (data.summary) {
    const same = was && was.text === data.text && was.markdown === data.markdown;
    const plain = same ? was.plain : data.markdown ? mdPlain(data.text) : data.text;
    const text = mdCut(plain, data.max);
    if (live.textContent !== text) live.textContent = text;
    live.markdown = data;
    live.markdownState = { text: data.text, markdown: data.markdown, plain: plain };
    return;
  }
  const extra = JSON.stringify([data.annotations, data.paras]), renderer = ENGINE_PARTS.md;
  live.markdown = data;
  const sameRenderer = was && was.renderer === renderer;
  if (sameRenderer && was.text === data.text && was.extra === extra) return;
  const incremental = renderer === mdLite;
  const append = incremental && sameRenderer && data.text.startsWith(was.text) && was.extra === extra && !data.annotations.length && !data.paras.length;
  const from = append ? was.safe : 0, progress = { safe: 0, count: 0, continuation: from > 0 };
  const nextBody = document.createElement('div');
  const html = incremental ? mdLite(data.text.slice(from), progress) : mdHtml(data.text);
  nextBody.innerHTML = annotationHtml(html + data.paras.map(function (text) { return '<p>' + h(text) + '</p>'; }).join(''), data.annotations, true);
  const body = live.querySelector(':scope > .md'), fresh = nextBody.querySelector(':scope > .md');
  if (append && from > 0 && body) {
    while (body.childNodes.length > was.fixed) body.lastChild.remove();
    if (fresh) body.append.apply(body, Array.from(fresh.childNodes));
  } else live.replaceChildren.apply(live, Array.from(nextBody.childNodes));
  live.markdownState = { text: data.text, extra: extra, renderer: renderer, safe: from + progress.safe, fixed: (append ? was.fixed : 0) + progress.count };
  foldMirror(live.closest('.fold-head'));
}
OWN.markdown = mdUpdate;
treeIn(function (nodes) {
  nodes.forEach(function (node) {
    (node.matches('[data-own="markdown"]') ? [node] : Array.from(node.querySelectorAll('[data-own="markdown"]'))).forEach(function (body) { if (!body.markdownState) mdUpdate(body, body); });
  });
});

/* 正文里的公式和 Mermaid 图（同一个正文组件）：组件只认语法；真正的绘制交给平台层 PLATFORM.richRender(kind, src, inline) → Promise<html>
   （网页版按需加载渲染库）。画好的结果按源文本缓存：重画时直接放进去，不闪；还没画好或画不了时显示源文本 */
const MD_RICH = {};
function mdRich(kind, src, inline) {
  const k = kind + (inline ? ':i:' : ':b:') + src, done = MD_RICH[k], tag = inline ? 'span' : 'div';
  return '<' + tag + ' class="md-rich" data-rich="' + kind + '"' + (inline ? ' data-inline' : '') + ' data-src="' + h(src) + '"' + (done ? ' data-done' : '') + '>' + (done || (inline ? '<code>' + h(src) + '</code>' : '<pre><code>' + h(src) + '</code></pre>')) + '</' + tag + '>';
}
treeIn(function (ns) {   /* 进树就画（整页重画、只重画一条消息、弹窗局部更新都一样） */
  ns.forEach(function (n) { (n.matches('.md-rich') ? [n] : Array.prototype.slice.call(n.querySelectorAll('.md-rich'))).filter(function (el) { return el.isConnected && !el.closest('[inert]') && !el.hasAttribute('data-done') && !el.hasAttribute('data-busy'); }).forEach(function (el) {
    const kind = el.dataset.rich, src = el.dataset.src, inline = el.hasAttribute('data-inline'), k = kind + (inline ? ':i:' : ':b:') + src;
    el.setAttribute('data-busy', '');
    settleHold(PLATFORM.richRender(kind, src, inline)).then(function (html) { MD_RICH[k] = html; document.querySelectorAll('.md-rich[data-busy]').forEach(function (x) { if (!x.closest('[inert]') && x.dataset.src === src && x.dataset.rich === kind) { x.innerHTML = html; x.removeAttribute('data-busy'); x.setAttribute('data-done', ''); foldMirror(x.closest('.fold-head')); } }); },
      function () { el.removeAttribute('data-busy'); el.setAttribute('data-done', ''); foldMirror(el.closest('.fold-head')); });   /* 画不了：留源文本 */
  }); });
});
/* 代码块的轻量高亮（只认注释、字符串、关键字；CSS 认属性名），只在写了语言的代码块里用 */
const MD_KW = /\b(export|function|const|let|var|return|import|from|if|else|for|while|class|new|async|await|type|interface)\b/g;
function mdCode(src, lang) {
  if (!lang) return h(src);
  const keep = [], ph = function (cls, x) { keep.push('<span class="' + cls + '">' + x + '</span>'); return '\u0000' + (keep.length - 1) + '\u0000'; };
  let s = h(src).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, function (m) { return ph('c', m); }).replace(/&#39;[^\n]*?&#39;|&quot;[^\n]*?&quot;|'[^'\n]*'/g, function (m) { return ph('s', m); });
  s = lang === 'css' ? s.replace(/(^|\n)(\s+)([\w-]+)(?=:)/g, function (m, a, b, c) { return a + b + ph('k', c); }) : s.replace(MD_KW, function (m) { return ph('k', m); });
  return s.replace(/\u0000(\d+)\u0000/g, function (m, i) { return keep[+i]; });
}
/* 代码块的复制按钮：从同一个代码块里取原文（看到的字就是复制的字），闪的是按下的按钮。 */
A.copyCode = function (d, el) {
  const block = el && el.closest ? el.closest('pre') : null;
  const code = block && block.querySelector('code');
  if (code) copyText(code.textContent, el);
};
