import { button, check, dropdown, el, field, format, modal, tr } from './controls.js';
import { quoteText } from './message-info.js';
import { action, dateTime } from './live.js';

// The browser contributes selectors only. The server supplies all export text.
export function sources(message, owner) {
  const messageId = message.id;
  return [
    { title: message.role === 'assistant' && quoteText(message) !== message.text ?
      tr('整条消息（含原始指令）', 'Whole message including original directive') : tr('整条消息', 'Whole message'),
      selector: { messageId, kind: 'message' } },
    ...(message.blocks || []).map(block => ({
      title: tr('内容块 · ', 'Block · ') + block.title,
      selector: { messageId, kind: 'block', blockId: block.id }, text: block.text,
    })),
    ...(owner ? (message.events || []).filter(event => event.type === 'tool.result' && event.result).map(event => ({
      title: 'CLI · ' + (event.name || event.toolId || event.seq), selector: { messageId, kind: 'cli', seq: event.seq },
      text: format(event.result),
    })) : []),
  ];
}

// Textarea selection offsets count CRLF as one UTF-16 code unit. Archive
// selectors address the exact original string stored in the ledger.
export function excerptSelector({ id: messageId, text }, start, end) {
  if (start === end) throw Error(tr('请在上方选中一段正文。', 'Select part of the response above.'));
  const offset = index => {
    let raw = index;
    for (const pair of text.matchAll(/\r\n/g)) {
      if (pair.index >= raw) break;
      raw++;
    }
    return raw;
  };
  return { messageId, kind: 'cli', start: offset(start), end: offset(end) };
}

export function wrapLines(text, width, measure) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return text.split(/\r\n?|\n/).flatMap(paragraph => {
    const lines = [];
    let line = '', used = 0;
    for (const { segment } of segmenter.segment(paragraph)) {
      const size = measure(segment);
      if (line && used + size > width) {
        lines.push(line);
        line = '';
        used = 0;
      }
      line += segment;
      used += size;
    }
    lines.push(line);
    return lines;
  });
}

function saveLink(blob, name) {
  const link = el('a', name);
  link.href = URL.createObjectURL(blob);
  link.download = name;
  return link;
}

async function picture(packet, title, links, dialog) {
  const canvas = el('canvas');
  canvas.width = 1080;
  const ctx = canvas.getContext('2d');
  const theme = getComputedStyle(document.body);
  const color = key => theme.getPropertyValue(key).trim();
  const textFont = '28px ' + color('--font-text');
  ctx.font = textFont;
  const lines = [];
  for (const item of packet.items) {
    const name = item.title + ' · ' + dateTime(item.timestamp);
    const measure = char => ctx.measureText(char).width;
    lines.push(...wrapLines(name, 952, measure).map(text => ({ text, header: true })));
    lines.push(...wrapLines(format(item.text), 952, measure).map(text => ({ text })), { text: '' });
  }
  // Keep the canvas below common height limits. Extremely long selections
  // produce numbered pages with separate links so no browser drops a file.
  const pages = Math.ceil(lines.length / 300);
  for (let page = 0; page < pages && dialog.open; page++) {
    const part = lines.slice(page * 300, (page + 1) * 300);
    canvas.height = 160 + part.length * 44;
    ctx.fillStyle = color('--bg-page');
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = color('--fg-strong');
    ctx.font = '600 36px ' + color('--font-text');
    ctx.fillText(title, 64, 68, 790);
    ctx.font = textFont;
    ctx.fillText((page + 1) + ' / ' + pages, 910, 68, 110);
    part.forEach(({ text, header }, index) => {
      ctx.fillStyle = color(header ? '--accent-fg' : '--fg');
      ctx.fillText(text, 64, 136 + 44 * index, 952);
    });
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!dialog.open) return;
    if (!blob) throw Error(tr('图片生成失败，请减少选择范围。', 'Could not create this image. Choose fewer items.'));
    const link = saveLink(blob, 'Clowder-' + (page + 1) + '.png');
    links.append(link);
    if (pages === 1) link.click();
  }
}

export function outputSheet({ packet, thread, project, chosen, archive, run, go }) {
  const { dialog, content, fail } = modal('export-dialog', tr('核对来源与导出', 'Review sources and export'));
  const files = el('div', null, 'tools file-links');
  const controls = el('div', null, 'tools');
  const clear = () => {
    for (const link of files.querySelectorAll('a')) URL.revokeObjectURL(link.href);
    files.replaceChildren();
  };
  dialog.addEventListener('close', clear);
  const selectors = packet.items.map(({ messageId, kind, seq, blockId, start, end }) => ({
    messageId, kind, ...(kind === 'cli' && (seq == null ? { start, end } : { seq })), ...(kind === 'block' && { blockId }),
  }));
  const original = new Map(thread.messages.map(item => [item.id, item]));
  const includesPrivate = selectors.some(item => original.get(item.messageId)?.privateTo);
  content.append(el('strong', (chosen ? tr('已选择 ', 'Selected ') : tr('全部可见记录 ', 'All visible records ')) + selectors.length),
    el('pre', packet.text, 'archive-preview'));
  if (includesPrivate) content.append(el('p', tr('包含私密内容，仅供本人导出。', 'Contains private material. Personal export only.'), 'issue'));
  const exportFile = async kind => {
    const result = await archive('export', { items: selectors });
    if (!dialog.open) return;
    if (result.text !== packet.text) throw Error(tr('来源已变更，请重新核对。', 'Sources changed. Review the selection again.'));
    clear();
    if (kind === 'png') return picture(result, thread.name, files, dialog);
    const blob = new Blob([kind === 'json' ? JSON.stringify(result, null, 2) : result.text],
      { type: kind === 'json' ? 'application/json' : 'text/plain;charset=utf-8' });
    const link = saveLink(blob, 'Clowder.' + kind);
    files.append(link);
    link.click();
  };
  for (const [kind, name] of [['txt', tr('导出文本', 'Export text')], ['json', 'JSON'], ['png', tr('生成长图', 'Long image')]]) {
    const save = action(name, 'archive.export', () => exportFile(kind), fail);
    save.dataset.format = kind;
    controls.append(save);
  }
  content.append(controls, files);
  if (!chosen || !selectors.every(item => original.get(item.messageId)?.canForward)) return;
  const targets = project.threads.filter(row => row.role === 'owner' && row.id !== thread.id);
  if (!targets.length) {
    content.append(el('p', tr('在此项目新建另一段对话后即可转发。', 'Create a second chat in this project to forward the selection.'), 'subtle'));
    return;
  }
  const title = tr('转发到本项目的其他对话', 'Forward to another chat in this project');
  const picker = dropdown(title, [['', tr('请选择对话', 'Choose a chat')], ...targets.map(row => [row.id, row.name + ' · ' + row.id.slice(0, 6)])], '');
  picker.name = 'targetThreadId';
  const authorize = check(tr('允许目标对话的读者查看上方选中内容', 'Allow readers of that chat to see the selection'));
  const consent = authorize.querySelector('input');
  consent.name = 'authorize';
  picker.onchange = () => { consent.checked = false; };
  const forward = action(tr('确认转发', 'Forward selection'), 'message.forward', async () => {
    if (!picker.value || !consent.checked) throw Error(tr('请选择目标并确认授权。', 'Choose a destination and confirm access.'));
    const result = await run('message.forward', {
      items: selectors, targetThreadId: picker.value, authorize: true, previewDigest: packet.digest,
    });
    dialog.close();
    await go(result.targetThreadId, result.messageId);
  }, fail, 'accent');
  content.append(field(title, picker), authorize, forward);
}

export function replaySheet(messages, locate, thread) {
  const { dialog, content, fail } = modal('replay-dialog', tr('按时间回放', 'Chronological replay'));
  const position = Object.assign(el('input'), { type: 'range', min: 1, max: messages.length, value: 1 });
  position.setAttribute('aria-label', tr('回放位置', 'Playback position'));
  const output = el('section', null, 'unit');
  const controls = el('div', null, 'tools');
  const step = delta => { position.value = position.valueAsNumber + delta; draw(); };
  const previous = button(tr('上一条', 'Previous'), () => step(-1));
  const next = button(tr('下一条', 'Next'), () => step(1));
  const play = button('', () => {
    if (timer) return stop();
    if (position.valueAsNumber === messages.length) position.value = 1;
    timer = setInterval(() => step(1), 3000);
    draw();
  });
  let timer;
  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = tr('播放', 'Play');
  }
  function draw() {
    const index = position.valueAsNumber - 1;
    const item = messages[index];
    previous.disabled = index === 0;
    next.disabled = index === messages.length - 1;
    if (next.disabled) stop();
    play.textContent = timer ? tr('暂停', 'Pause') : tr('播放', 'Play');
    output.dataset.replayId = item.id;
    output.replaceChildren(el('strong', [position.value + ' / ' + messages.length, item.memberId || tr('用户', 'User'),
      dateTime(item.timestamp), item.privateTo && tr('私密', 'Private')].filter(Boolean).join(' · ')),
      el('p', quoteText(item, thread)), action(tr('定位原文', 'Locate'), 'archive.locate', async () => {
        await locate(item);
        dialog.close();
      }, fail));
  }
  dialog.addEventListener('close', stop);
  position.oninput = draw;
  controls.append(previous, play, next);
  content.append(position, controls, output);
  draw();
}
