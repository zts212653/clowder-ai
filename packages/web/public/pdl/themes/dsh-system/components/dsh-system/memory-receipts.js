/* @layer: projection
 * @host-contract: chatMessageVM memory group rows, matterDiff and pvRow
 * @shim-until: n/a; retain until the Host has collapsed matter write summaries. */
'use strict';

(function () {
  const drawRow = pvRow;
  const written = new Set(['applied', 'saved', 'updated', 'written', 'completed', 'joined', 'deduped']);
  const operations = new Map([
    ['create', ['新建事项', 'Created matter']],
    ['append', ['追加进展', 'Added progress']],
    ['edit', ['修改事项', 'Edited matter']],
    ['correct', ['更正事项', 'Corrected matter']],
    ['retire_entry', ['停用来源', 'Retired source']],
    ['retire', ['停用事项', 'Retired matter']],
    ['forget', ['遗忘事项', 'Forgot matter']],
  ]);
  const tr = (zh, en) => S.lang === 'en' ? en : zh;

  function addedLine(diff) {
    return diff?.hunks
      .map(([, lines]) => lines.find(([kind, text]) => kind === '+' && text.trim())?.[1])
      .find(Boolean);
  }

  pvRow = function (template, row, root, listId) {
    const native = drawRow(template, row, root, listId);
    const write = row?.write;
    if (!listId || listId !== row?.groupKey || row.target !== 'matter' || !write ||
        !written.has(row.state) || row.unreadable || row.redacted || row.error ||
        native.expand == null || rowOpen(listId, native.key)) return native;

    let operation = operations.get(write.op);
    if (!operation) return native;

    if (write.op === 'append' && write.joined) operation = ['关联已有来源', 'Linked existing source'];
    if (write.op === 'edit') {
      if (write.title && write.description) operation = ['修改标题和概览', 'Edited title and overview'];
      else if (write.title) operation = ['修改标题', 'Edited title'];
      else if (write.description) operation = ['修改概览', 'Edited overview'];
    }

    const label = tr(...operation) + ' · v' + write.revision;
    if (write.op === 'forget') {
      const status = native.sub ? native.sub + ' · ' : '';
      return { ...native, sub: status + '<span class="dsh-memory-receipt-op">' + h(label) + '</span>' };
    }

    const source = row.sources[0];
    const sourceText = source?.status === 'redacted' ? '' : source?.summary || source?.quote;
    const excerpt = [addedLine(write.title), addedLine(write.description), sourceText]
      .map(text => text?.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' / ');
    const fallback = write.joined
      ? tr('未新增来源', 'No new source')
      : write.sourcesChanged
        ? tr('已调整来源', 'Sources changed')
        : tr('详细变更见展开内容', 'Expand to see changes');
    const chars = Array.from(excerpt || fallback);
    const summary = chars.length > 120 ? chars.slice(0, 119).join('') + '…' : chars.join('');
    return { ...native, sub: '<span class="dsh-memory-receipt" title="' + h(label + ' · ' + summary) + '">' +
      '<span class="dsh-memory-receipt-op">' + h(label) + '</span> · ' + h(summary) + '</span>' };
  };
})();
