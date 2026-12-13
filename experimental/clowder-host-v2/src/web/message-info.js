import { assistantProse } from '../kernel/assistant-prose.js';
import { button, displayModel, el, format, tr } from './controls.js';

const measures = () => [
  ['inputTokens', tr('输入', 'Input')], ['outputTokens', tr('输出', 'Output')], ['totalTokens', tr('总计', 'Total')],
  ['contextTokens', tr('上下文', 'Context')], ['contextLimit', tr('上下文上限', 'Context limit')],
  ['cost', tr('费用', 'Cost')], ['remaining', tr('剩余额度', 'Remaining quota')],
  ['used', tr('已用额度', 'Quota used')], ['limit', tr('额度上限', 'Quota limit')],
];

export function modelLabel(source) {
  if (source === 'served') return tr('服务端报告', 'Provider reported');
  if (source === 'session') return tr('会话确认', 'Session confirmed');
  if (source === 'requested') return tr('仅请求', 'Requested only');
  if (source === 'configured') return tr('仅配置', 'Configured only');
  return tr('来源未知', 'Source unknown');
}

const metric = (key, value) => key === 'cost' ? Number(value.toPrecision(12)) + ' USD' : value;

export function usageSummary(data = {}) {
  return measures().filter(([key]) => data[key] != null)
    .map(([key, name]) => name + ' ' + metric(key, data[key]))
    .join(' · ');
}

// A label only reflects an event published by this message. Never infer
// progress from a timer, elapsed silence, or private reasoning content.
export function activityText({ status, events = [] }) {
  const item = events.findLast(e => ['delta', 'thinking', 'blocked', 'tool.start', 'tool.result', 'quota'].includes(e.type));
  if (!item) return '';
  if (item.type === 'quota') return item.result || tr('请核对额度', 'Check quota');
  if (item.type === 'tool.result') return [item.name || item.toolId, tr('工具结果', 'Tool result')].filter(Boolean).join(' · ');
  if (status !== 'running') return '';
  if (item.type === 'thinking') return tr('正在推理', 'Reasoning');
  if (item.type === 'blocked') return tr('等待处理', 'Blocked');
  if (item.type === 'tool.start') return [item.name || item.toolId, tr('工具调用中', 'Calling tool')].filter(Boolean).join(' · ');
  return '';
}

function copyButton(label, value) {
  const control = button(label, async () => {
    try {
      await navigator.clipboard.writeText(value);
      control.textContent = tr('已复制', 'Copied');
    } catch {
      control.textContent = tr('无法写入剪贴板，请手动复制', 'Clipboard unavailable. Select the text to copy.');
    }
    setTimeout(() => { control.textContent = label; }, 2200);
  }, 'copy');
  return control;
}

// Standalone decisions have their own evidence in the activity view.
export const replyText = (text, incomplete) => assistantProse(text, incomplete, true);

export function quoteText(message, thread) {
  if (message.role !== 'assistant') return message.text;
  const body = replyText(message.text, message.status !== 'completed');
  if (body) return body;
  // Only use the recorded outcome of this visible response, never the proposed action in raw text.
  const step = message.outcome ?? thread?.messages.find(item => item.id === message.id)?.outcome ??
    thread?.council?.tasks.flatMap(task => task.history)
      .find(event => event.type === 'response' && event.responseId === message.id);
  return step?.action && step.text || tr('查看原文', 'Inspect original');
}

// Render the supported Markdown subset as text nodes. An unfinished fence
// remains code while the stream is open. Inline HTML is always literal text.
export function renderMarkdown(entry, text, label, streaming = false) {
  const inline = (node, value) => {
    value.split(/(\*\*[^*\r\n]+\*\*|\x60[^\x60\r\n]+\x60)/g).forEach((part, index, parts) => {
      if (index % 2) {
        node.append(part.startsWith('**') ? label('b', part.slice(2, -2)) : label('code', part.slice(1, -1)));
        return;
      }
      // A chunk may end halfway through the last heading. Only style the
      // unfinished emphasis during streaming. Leave literals and code alone.
      const tail = streaming && index === parts.length - 1 && text.endsWith(value) && !part.includes('\x60') &&
        /(?:^|[\s，：。！？])(\*\*(?!\s)([^*\r\n]*)\*?)$/u.exec(part);
      if (tail) node.append(part.slice(0, -tail[1].length), label('b', tail[2]));
      else node.append(part);
    });
  };
  let paragraph = [], code = [], fence, list;
  const flush = () => {
    if (!paragraph.length) return;
    const p = label('p', '');
    inline(p, paragraph.join('\n'));
    entry.append(p);
    paragraph = [];
  };
  const block = () => {
    const pre = label('pre', '');
    const raw = code.join('\n');
    pre.append(label('code', raw));
    if (fence) pre.dataset.language = fence;
    entry.append(pre);
    code = [];
    fence = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    if (fence !== undefined) {
      if (/^\s*\x60{3,}\s*$/.test(line)) block();
      else code.push(line);
      continue;
    }
    const start = /^\s*\x60{3,}\s*([\w.+-]*)\s*$/.exec(line);
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    const bullet = /^\s*([-*+]|\d+\.)\s+(.+)/.exec(line);
    const quote = /^>\s?(.*)/.exec(line);
    if (start || heading || bullet || quote || !line.trim()) flush();
    if (!bullet) list = undefined;
    if (start) fence = start[1];
    else if (heading || quote) {
      const node = label(heading ? 'h' + Math.min(heading[1].length + 2, 6) : 'blockquote', '');
      inline(node, heading ? heading[2] : quote[1]);
      entry.append(node);
    } else if (bullet) {
      const tag = /^\d/.test(bullet[1]) ? 'ol' : 'ul';
      if (list?.tag !== tag) {
        list = { tag, root: label(tag, '') };
        entry.append(list.root);
      }
      const item = label('li', '');
      inline(item, bullet[2]);
      list.root.append(item);
    } else if (line.trim()) paragraph.push(line);
  }
  flush();
  if (fence !== undefined) block();
}

function trace(message, events) {
  const { request, model, usage = {} } = message;
  const unknown = tr('未上报', 'Not reported');
  const details = el('details', null, 'trace');
  const visible = events.filter(item => item.type !== 'delta');
  details.append(el('summary', tr('模型、工具与用量', 'Model, tools and usage') + ' · ' + visible.length));
  if (request) {
    const asked = [request.provider, request.carrier, request.accountId, request.model, request.effort].filter(Boolean);
    details.append(el('p', tr('请求配置 ', 'Requested ') + asked.join(' · '), 'requested-model'));
  }
  details.append(el('p', tr('模型 · ', 'Model · ') + modelLabel(message.modelSource) + ' ' + (model || unknown), 'actual-model'));
  const totals = el('dl', null, 'metrics');
  for (const [key, name] of measures()) {
    if (usage[key] == null && ['remaining', 'limit', 'used'].includes(key)) continue;
    const value = usage[key] == null ? unknown : metric(key, usage[key]);
    const dd = el('dd', value);
    dd.dataset.measure = key;
    if (key === 'cost' && usage.cost != null) dd.title = usage.cost + ' USD';
    totals.append(el('dt', name), dd);
  }
  details.append(totals);
  for (const item of visible) {
    const row = el('div', null, 'trace-row');
    Object.assign(row.dataset, { seq: String(item.seq), type: item.type, truncated: String(!!item.truncated) });
    row.append(el('small', ['#' + item.seq, item.type, item.name, item.toolId, item.model && modelLabel(item.modelSource), item.model,
      item.elapsedMs != null && item.elapsedMs + ' ms', item.truncated && tr('已截断', 'Truncated'),
      usageSummary(item.usage)].filter(Boolean).join(' · ')));
    if (item.result != null) row.append(el('pre', format(item.result)));
    details.append(row);
  }
  return details;
}

export function messageInfo(entry, message, room, composer, readable = message.text) {
  const { attachments = [], references = [], replyTo, events = [], request, usage } = message;
  entry.dataset.seq = String(events.at(-1)?.seq || 0);
  const source = (id, prefix) => {
    const found = room.messages.find(item => item.id === id);
    const details = el('details', null, 'source');
    details.dataset.source = id;
    const excerpt = found && quoteText(found, room);
    const label = found ? [found.memberName, excerpt.slice(0, 70)].filter(Boolean).join(' · ') : tr('来源不可见', 'Source unavailable');
    details.append(el('summary', prefix + label));
    if (found) {
      const jump = button(tr('转到原消息', 'Go to source'), () => {
        const source = [...document.getElementById('messages').children].find(node => node.dataset.message === id);
        source?.scrollIntoView({ block: 'center' });
        source?.focus({ preventScroll: true });
      });
      details.append(el('blockquote', excerpt), jump);
    }
    entry.append(details);
  };
  entry.tabIndex = -1;
  if (replyTo) source(replyTo, tr('回复 ', 'Reply to '));
  references.forEach(id => source(id, tr('引用 ', 'Quoted ')));
  for (const item of attachments) {
    const details = el('details');
    details.dataset.attachment = item.name;
    details.append(el('summary', item.name + ' · ' + item.type));
    if (/^image\/(png|jpeg|webp|gif|avif)$/i.test(item.type)) {
      details.append(Object.assign(el('img'), { alt: item.name, src: item.data, loading: 'lazy' }));
    }
    const save = el('a', tr('下载附件', 'Download attachment'));
    save.href = item.data;
    save.download = item.name;
    details.append(save);
    entry.append(details);
  }
  const status = [message.model && modelLabel(message.modelSource) + ' ' + displayModel(message.model), usageSummary(usage)].filter(Boolean);
  if (status.length) {
    const footer = el('small', status.join(' · '), 'usage');
    if (message.model) footer.title = message.model;
    entry.append(footer);
  }
  const activity = activityText(message);
  if (activity) entry.append(el('small', activity, 'tool'));
  if (request || events.length) entry.append(trace(message, events));
  if (room.role === 'owner' && message.id) {
    const tools = el('div', null, 'message-tools');
    tools.append(button(tr('回复', 'Reply'), () => composer.from(message, true)),
      button(tr('引用', 'Quote'), () => composer.from(message, false)));
    if (readable) tools.append(copyButton(tr('复制', 'Copy'), readable));
    entry.append(tools);
  }
}
