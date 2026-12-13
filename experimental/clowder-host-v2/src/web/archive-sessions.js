import { quoteText } from './message-info.js';
import { button, dropdown, el, field, tr } from './controls.js';
import { action, agents, dateTime, editAction, memberName, statusLabel } from './live.js';

export function sessionRows({ thread, run, go, fail }) {
  const rows = [];
  const members = agents(thread).map(m => [m.id, m.name + ' · ' + m.id.slice(0, 6)]);
  const who = id => memberName(thread, id);
  if (members.length) {
    const actions = el('section', null, 'unit');
    const pair = el('div', null, 'fields');
    const source = tr('当前成员', 'Member');
    const destination = tr('交接给', 'Hand off to');
    const member = dropdown(source, members, members[0][0]);
    member.name = 'memberId';
    pair.append(field(source, member));
    const receiver = dropdown(destination, members, members[1]?.[0]);
    receiver.name = 'targetMemberId';
    if (members.length > 1) pair.append(field(destination, receiver));
    const tools = el('div', null, 'tools');
    const commands = [
      ['session.import', tr('导入本机会话', 'Import local session')],
      ['session.compress', tr('压缩公开历史', 'Compress public history')],
      ...(members.length > 1 ? [['handoff.propose', tr('提议交接', 'Propose handoff')]] : []),
    ];
    for (const [type, title] of commands) {
      tools.append(action(title, type, () => {
        const data = { memberId: member.value };
        if (type === 'handoff.propose') data.targetMemberId = receiver.value;
        if (type !== 'session.compress') return run(type, data);
        editAction({ label: title, type, input: false, run: () => run(type, data),
          hint: tr('保留原有消息。下次发言将从公开历史摘要开始新会话。', 'Original messages stay intact. The next run starts a new session from the public summary.') });
      }, fail));
    }
    actions.append(el('strong', tr('会话链与交接', 'Sessions and handoffs')), pair, tools,
      el('small', tr('仅使用此对话的公开记录。接收人获批后使用交接摘要。', 'Only public records in this chat are used. The recipient gets a summary once approved.')));
    rows.push(actions);
  }
  for (const item of thread.handoffs || []) {
    const card = el('section', null, 'unit');
    card.dataset.handoff = item.handoffId;
    card.append(el('strong', who(item.memberId) + ' → ' + who(item.targetMemberId)), el('p', statusLabel(item.status)));
    if (item.status === 'pending') {
      const tools = el('div', null, 'tools');
      for (const [type, label] of [['handoff.approve', tr('批准交接', 'Approve')], ['handoff.reject', tr('拒绝交接', 'Reject')]]) {
        tools.append(action(label, type, () => run(type, { handoffId: item.handoffId }), fail));
      }
      card.append(tools);
    }
    rows.push(card);
  }
  for (const item of thread.summaries?.toReversed() || []) {
    const summary = el('details', null, 'unit');
    summary.dataset.summary = item.summaryId;
    summary.append(el('summary', [tr('摘要', 'Summary'), who(item.memberId), dateTime(item.createdAt)].join(' · ')), el('p', item.text));
    rows.push(summary);
  }
  for (const session of thread.sessions?.toReversed() || []) {
    const card = el('section', null, 'unit');
    card.dataset.chain = session.chainId;
    const label = [who(session.memberId), session.provider, session.carrier, dateTime(session.createdAt)];
    card.append(el('strong', label.join(' · ')),
      el('small', [session.previousId?.slice(0, 8), session.chainId.slice(0, 8)].filter(Boolean).join(' → ') +
        (session.current ? tr(' · 当前', ' · Current') : '') + (session.imported ? tr(' · 已导入', ' · Imported') : '')));
    for (const id of session.messageIds || []) {
      const message = thread.messages.find(row => row.id === id);
      if (message) card.append(button(tr('查看答复 · ', 'View response · ') + quoteText(message, thread).slice(0, 60), () => go(thread.id, id)));
    }
    if (!session.current) {
      const type = 'session.recover';
      const label = tr('恢复此会话', 'Resume this session');
      card.append(action(label, type, () => {
        editAction({ label, type, input: false, hint: tr('下次发言将继续这里选中的会话。', 'Your next message resumes this session.'),
          run: () => run(type, { memberId: session.memberId, chainId: session.chainId }) });
      }, fail));
    }
    rows.push(card);
  }
  for (const branch of thread.branches || []) {
    const link = button(tr('关联分支 · ', 'Related branch · ') + branch.name, () => go(branch.threadId));
    link.dataset.branch = branch.threadId;
    rows.push(link);
  }
  return rows;
}
