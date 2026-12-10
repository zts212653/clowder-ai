/* 石墨 · 回复末尾的签名。
   宿主的提示词让每只猫在回复末尾签一行「[昵称/模型🐾]」。是谁说的，头部已经有了；这一行在石墨里不画在正文里，
   模型名挪到头部、排在时间后面，和时间一样悬停才出（样式在 g3-chat.css / g9-reveal.css）。
   只改画出来的样子：消息原文没动，复制、导出、发到外部渠道的还带着签名；要让猫不写，得改宿主的提示词。
   认的是：整行就是一条带爪印的签名、署名是这条消息的作者（「家族·昵称」也算）；最后一行还认跟在句子后面的。
   别的猫的签名、代码块里的、写在句子中间的都是正文，不动。
   引用条、摘录这类一行的摘要，只去掉末尾那一条。
   末尾写了一半的签名（回复还在往外写的时候会有）也不画，免得闪一下；正文在往外写的那个气泡上没有可认的标记，所以不分写没写完 */
'use strict';
const SIG_LINE = /^`?\[([^[\]\n/]+)(?:\/([^[\]\n]+?))?🐾(?:@[^[\]\n]+)?\]`?$/u;
const SIG_TAIL = /`?\[([^[\]\n/]+)(?:\/([^[\]\n]+?))?🐾(?:@[^[\]\n]+)?\]`?$/u;
const SIG_EXCERPT = /\s*`?\[[^[\]\n]*🐾[^[\]\n]*\]`?\s*$/u;
function sigOwn(id, name) { id = id.trim(); return !!name && (id === name || id.endsWith('·' + name)); }
/* 正文 → 去掉签名后的正文和签名里的模型名；一条签名都没有时原样返回 */
function sigStrip(text, name) {
  const lines = text.split('\n'), kept = [];
  let fenced = false, model = '', cut = false;
  lines.forEach(function (line) {
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) fenced = !fenced;
    const m = fenced ? null : SIG_LINE.exec(t);
    if (m && sigOwn(m[1], name)) { cut = true; if (m[2]) model = m[2].trim(); } else kept.push(line);
  });
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  if (!fenced && kept.length) {
    const last = kept[kept.length - 1].trimEnd(), m = SIG_TAIL.exec(last), part = last.trim().replace(/^`/, '');
    if (m && sigOwn(m[1], name)) { cut = true; if (m[2]) model = m[2].trim(); kept[kept.length - 1] = last.slice(0, m.index); }
    else if (name && part[0] === '[' && part.indexOf(']') < 0 && (('[' + name + '/').indexOf(part) === 0 || part.indexOf('[' + name + '/') === 0 || part.indexOf('[' + name + '🐾') === 0)) { cut = true; kept.pop(); }
  }
  const rest = kept.join('\n').trimEnd();
  return cut && rest ? { text: rest, model: model } : { text: text, model: '' };   /* 整条只有签名的不动：不留一条空消息 */
}
/* 正文组件每次更新都经过这里（引擎登记的更新函数和进树时的首次绘制是同一个）。
   头部的属性每次重画会被引擎照声明同步掉，所以每次都重新写上；取过一次的结果记在这份数据上，同一份数据不取第二遍 */
const sigMdUpdate = mdUpdate;
mdUpdate = OWN.markdown = function (live, next) {
  const data = mdData(next);
  if (data && typeof data.text === 'string') {
    if (data.summary) { if (!data.gSig) { data.gSig = { model: '' }; data.text = data.text.replace(SIG_EXCERPT, '') || data.text; } }
    else {
      const msg = live.closest('.msg.cat'), head = msg && msg.querySelector(':scope > .author-row > .msg-head');
      if (head) {
        if (!data.gSig) {
          const who = head.querySelector('.msg-name');
          data.gSig = sigStrip(data.text, who ? who.textContent.trim() : '');
          data.text = data.gSig.text;
        }
        if (data.gSig.model) head.setAttribute('data-g-model', data.gSig.model);
      }
    }
  }
  return sigMdUpdate(live, next);
};
