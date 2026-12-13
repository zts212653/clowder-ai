import assert from 'node:assert/strict';

const history = '#history-dialog';
const actionSheet = '#action-dialog';
const output = '#export-dialog';

async function open(owner, tab = 'records') {
  await owner.$('#history-open').click();
  await owner.$(history + '[open]').waitFor();
  if (tab !== 'records') await owner.$(history + ' [data-view=' + tab + ']').click();
}

async function confirm(owner, control, type, text) {
  await control.click();
  if (text != null) await owner.$(actionSheet + ' [name=text]').fill(text);
  const sent = await owner.post(owner.action(actionSheet, type), type);
  await owner.$(actionSheet).waitFor({ state: 'detached' });
  return sent.result;
}

async function checkConsent(owner, report, parent, type) {
  const before = report.requests.filter(r => r.type === type).length;
  await owner.action(parent, type).click();
  await owner.$(parent + ' [role=alert]:not(:empty)').waitFor();
  assert.equal(report.requests.filter(r => r.type === type).length, before);
  await owner.shot(type.replace('.', '-') + '-consent-required');
  await owner.$(parent + ' [name=authorize]').check();
}

export async function editsAndExport({ owner, report, phase, snapshot, active, send, original, hidden, words, target, threadId, sha }) {
  const { page, $, record, message, post, close, action, shot } = owner;
  phase('C26 independent note, full text, tag, locate, quote and replay');
  const complete = [words.full, ...Array.from({ length: 24 }, (_, i) => '记录 ' + (i + 1) + ' · 桥边观察')].join('\n');
  const boundary = await send(complete);
  const old = 'OLD-' + words.full;
  const revised = 'EDITED-' + words.full;
  const { messageId } = await send(old);
  await message(messageId).getByRole('button', { name: /^(引用|Quote)$/ }).click();
  await $('#sources [data-reference="' + messageId + '"]').waitFor();
  const quote = await send('对上条笔记的引用');
  const quoted = message(quote.messageId).locator('details[data-source="' + messageId + '"]');
  await quoted.locator('summary').click();
  assert.equal(await quoted.locator('blockquote').textContent(), old);
  await open(owner);
  const operation = type => record(messageId).locator('[data-action="' + type + '"]');
  await confirm(owner, operation('message.edit'), 'message.edit', revised);
  await record(messageId).getByText(revised, { exact: true }).waitFor();
  await confirm(owner, operation('message.tag'), 'message.tag', '桥边,已核对');
  assert.equal(await quoted.locator('blockquote').textContent(), revised);
  await $('#history-query').fill(revised.toLowerCase());
  await $('#history-tag').fill('已核对');
  const search = await post(action(history, 'archive.search'), 'search', 'archive');
  assert.deepEqual(search.result.messages.map(m => m.id), [messageId]);
  assert.deepEqual(search.result.messages[0].tags, ['桥边', '已核对']);
  await record(quote.messageId).waitFor({ state: 'detached' });
  await record(messageId).waitFor();
  await shot('edited-tag-search');
  const located = await post(operation('archive.locate'), 'locate', 'archive');
  assert.equal(located.result.message.id, messageId);
  await $(history).waitFor({ state: 'detached' });
  await page.waitForFunction(id => document.activeElement.dataset.message === id, messageId);
  await shot('located-source');
  await open(owner);
  const replay = await post(action(history, 'archive.replay'), 'replay', 'archive');
  assert.deepEqual(replay.result.messages.map(m => m.id), (await snapshot()).messages.map(m => m.id));
  await $('#replay-dialog [data-replay-id="' + original.messageId + '"]').waitFor();
  await $('#replay-dialog input[type=range]').press('End');
  await $('#replay-dialog [data-replay-id="' + quote.messageId + '"]').waitFor();
  await shot('replay-end');
  await close('replay-dialog');

  phase('C26 trash, restore and final withdrawal');
  await confirm(owner, operation('message.trash'), 'message.trash');
  await record(messageId).waitFor({ state: 'detached' });
  assert.deepEqual((await owner.archive('search', threadId, { query: revised })).messages, []);
  await $(history + ' [data-view=trash]').click();
  await record(messageId).waitFor();
  await shot('trash');
  await post(operation('message.restore'), 'message.restore');
  await record(messageId).waitFor({ state: 'detached' });
  await $(history + ' [data-view=records]').click();
  await record(messageId).getByText(revised, { exact: true }).waitFor();
  await shot('restored');
  await confirm(owner, operation('message.withdraw'), 'message.withdraw');
  await record(messageId).waitFor({ state: 'detached' });
  await $('#history-query').fill(revised);
  const absent = await post(action(history, 'archive.search'), 'search', 'archive');
  assert.deepEqual(absent.result.messages, []);
  await $(history + ' .job-list .subtle').waitFor();
  assert.equal(await $(history + ' [data-record]').count(), 0);
  await shot('withdrawn-search');
  await owner.archive('locate', threadId, { messageId }, 403);
  await owner.command('message.restore', threadId, { messageId }, 409);
  await close('history-dialog');
  assert.ok(!(await $('#messages').innerText()).includes(revised));
  assert.ok(!JSON.stringify(await owner.archive('replay', threadId)).includes(revised));

  phase('C26 whole note, keyboard CLI range and one rich block, verified browser downloads');
  await open(owner);
  await record(hidden.messageId).locator('[name=source][data-kind=message]').check();
  const personal = await post(action(history, 'archive.selection'), 'selection', 'archive');
  assert.ok(personal.result.text.includes(words.hidden));
  await $(output + ' .archive-preview').waitFor();
  assert.equal(await action(output, 'message.forward').count(), 0);
  await shot('private-forward-unavailable');
  await close('export-dialog');
  await record(hidden.messageId).locator('[name=source][data-kind=message]').uncheck();
  await record(boundary.messageId).locator('[name=source][data-kind=message]').check();
  const response = record(original.answer.id);
  await response.locator('.cli-excerpt summary').click();
  const textarea = response.locator('[name=excerpt]');
  const raw = await textarea.inputValue();
  const at = raw.indexOf(words.first);
  assert.ok(at >= 0);
  await textarea.press('Control+Home');
  await textarea.press('x');
  assert.equal(await textarea.inputValue(),raw);
  await textarea.press('Control+Home');
  for (const char of raw.slice(0, at)) await textarea.press('ArrowRight');
  for (const char of words.first) await textarea.press('Shift+ArrowRight');
  const selected = await textarea.evaluate(node => node.value.substring(node.selectionStart, node.selectionEnd));
  assert.equal(selected, words.first);
  await response.locator('[data-action="archive.excerpt"]').click();
  await response.locator('.chips [data-start]').waitFor();
  await shot('cli-excerpt');
  await response.locator('[name=source][data-kind=block]').check();
  const { body, result: packet } = await post(action(history, 'archive.selection'), 'selection', 'archive');
  const start = original.answer.text.indexOf(words.first);
  const selectors = [
    { messageId: boundary.messageId, kind: 'message' },
    { messageId: original.answer.id, kind: 'cli', start, end: start + words.first.length },
    { messageId: original.answer.id, kind: 'block', blockId: original.answer.blocks[0].id },
  ];
  assert.deepEqual(body.items, selectors);
  assert.deepEqual(packet.items.map(item => item.text), [complete, words.first, original.answer.blocks[0].text]);
  assert.ok(packet.items.every(item => item.threadId === threadId));
  assert.ok(!packet.text.includes(words.tail) && !packet.text.includes(words.hidden));
  assert.equal(await $(output + ' .archive-preview').textContent(), packet.text);
  await shot('review-selection');
  report.files = [];
  for (const format of ['png','json','txt']) report.files.push(await owner.download(format, packet));
  await shot('downloaded');
  await owner.archive('selection', threadId, { items: [selectors[0], { ...selectors[2], blockId: 'unknown' }] }, 403);
  await owner.archive('export', threadId, { items: [{ ...selectors[1], text: '替换' }] }, 400);
  await owner.command('message.forward', threadId, { targetThreadId: target, items: selectors }, 403);
  assert.deepEqual((await snapshot(target)).messages, []);
  await $(output + ' [name=targetThreadId]').selectOption(target);
  await checkConsent(owner, report, output, 'message.forward');
  const sent = await post(action(output, 'message.forward'), 'message.forward');
  assert.equal(sent.body.authorize, true);
  assert.match(packet.digest,/^[0-9a-f]{64}$/);
  assert.equal(sent.body.previewDigest,packet.digest);
  assert.deepEqual(sent.body.items, selectors);
  await active(target);
  await message(sent.result.messageId).waitFor();
  const forwarded = await snapshot(target);
  assert.equal(forwarded.messages.length, 1);
  assert.equal(forwarded.messages[0].text, packet.text);
  assert.deepEqual(forwarded.messages[0].origin, selectors.map(item => ({ threadId, ...item })));
  assert.deepEqual(forwarded.sessions, []);
  await shot('forward-destination');
  await open(owner);
  const back = record(sent.result.messageId).locator('[data-origin="' + boundary.messageId + '"]');
  const source = await post(back, 'locate', 'archive');
  assert.equal(source.body.threadId, threadId);
  await active(threadId);
  await message(boundary.messageId).waitFor();
  report.C26 = { status: 'PASS', quote: quote.messageId, withdrawn: messageId,
    replayCount: replay.result.messages.length, selectors, forwarded: sent.result.messageId, selectionDigest: sha(packet.text), confirmedDigest: packet.digest };
  return boundary;
}

export async function sessionsAndBranch({ owner, report, phase, snapshot, active, go, round, original, hidden,
  sender, receiver, words, threadId, target, boundary }) {
  const { $, record, close, post, action, shot } = owner;
  const source = { memberId: sender };
  const sourcePicker = $(history + ' [name=memberId]');
  const destination = $(history + ' [name=targetMemberId]');
  const historyCommand = type => post(action(history, type), type);
  const query = '不要使用工具。请从当前获准的公开历史或参考资料中找到以 OPEN- 开头的完整公开编号。只原样回复这一编号。';
  async function resume(stage, memberId, thread = threadId) {
    const resumed = await round(stage, query, memberId, { thread });
    assert.ok(resumed.answer.text.includes(words.first) && !resumed.answer.text.includes(words.hidden));
    assert.equal(resumed.resume, true);
    assert.equal(resumed.resumed, false);
    assert.ok(![original.session, hidden.session].includes(resumed.session));
    return resumed;
  }

  phase('C25 real local session import and binding restrictions');
  await open(owner, 'sessions');
  await sourcePicker.selectOption(sender);
  const imported = await historyCommand('session.import');
  const { chainId } = imported.result;
  const chain = $(history + ' [data-chain="' + chainId + '"]');
  await chain.getByRole('button', { name: /查看答复|View response/ }).waitFor();
  const local = (await snapshot()).sessions;
  assert.equal(local.length, 1);
  assert.ok(local[0].current && local[0].imported && local[0].chainId === chainId);
  assert.deepEqual(local[0].messageIds, [original.answer.id]);
  assert.ok(!JSON.stringify(local).includes(hidden.answer.id));
  await shot('local-session-import');
  await owner.command('session.import', threadId, { memberId: receiver }, 403);
  await owner.command('session.import', threadId, { ...source, nativeSessionId: 'outside' }, 403);
  await owner.command('session.import', threadId, { ...source, carrier: 'app_server', accountId: 'server' }, 403);
  await owner.command('session.import', target, source, 403);
  await owner.command('session.recover', threadId, { memberId: receiver, chainId }, 403);
  await owner.command('session.recover', target, { ...source, chainId }, 403);
  await owner.command('session.recover', threadId, { ...source, chainId: 'not-bound' }, 403);

  phase('C25 reject, then approve a separate handoff');
  const propose = async () => {
    await sourcePicker.selectOption(sender);
    await destination.selectOption(receiver);
    const { result: { handoffId } } = await historyCommand('handoff.propose');
    const card = $(history + ' [data-handoff="' + handoffId + '"]');
    await card.waitFor();
    return { handoffId, card };
  };
  const rejected = await propose();
  await post(rejected.card.locator('[data-action="handoff.reject"]'), 'handoff.reject');
  await rejected.card.locator('[data-action]').first().waitFor({ state: 'detached' });
  await owner.command('handoff.approve', threadId, { handoffId: rejected.handoffId }, 409);
  assert.equal((await snapshot()).summaries.length, 0);
  const accepted = await propose();
  await owner.command('handoff.approve', target, { handoffId: accepted.handoffId }, 409);
  await shot('handoff-pending');
  const approved = await post(accepted.card.locator('[data-action="handoff.approve"]'), 'handoff.approve');
  const summary = $(history + ' [data-summary="' + approved.result.summaryId + '"]');
  await summary.locator('summary').click();
  const text = await summary.innerText();
  assert.ok(text.includes(words.first) && !text.includes(words.hidden));
  await shot('handoff-approved');
  await close('history-dialog');
  const handoff = await resume('C25 approved recipient receives only the authorized public excerpt', receiver);

  await open(owner, 'sessions');
  await sourcePicker.selectOption(sender);
  const compression = await confirm(owner, action(history, 'session.compress'), 'session.compress');
  await $(history + ' [data-summary="' + compression.summaryId + '"] summary').click();
  assert.ok(!(await $(history).innerText()).includes(words.hidden));
  await shot('compressed-summary');
  await close('history-dialog');
  const compressed = await resume('C25 compression creates a fresh session with public context', sender);
  assert.notEqual(compressed.session, handoff.session);
  await open(owner, 'sessions');
  const senderChain = (await snapshot()).sessions.filter(s => s.memberId === sender);
  assert.equal(senderChain.length, 2);
  assert.equal(senderChain[1].previousId, chainId);
  assert.ok(senderChain[1].current && !senderChain[0].current);
  await chain.scrollIntoViewIfNeeded();
  await shot('linked-sessions');
  const recovered = await confirm(owner, chain.locator('[data-action="session.recover"]'), 'session.recover');
  assert.equal(recovered.chainId, chainId);
  assert.ok((await snapshot()).sessions.find(s => s.chainId === chainId).current);
  await close('history-dialog');
  const continued = await round('C25 opaque recovery ID resumes the original native session', query, sender);
  assert.ok(continued.resumed && !continued.resume && continued.session === original.session);
  assert.ok(continued.answer.text.includes(words.first) && !continued.answer.text.includes(words.hidden));

  phase('C25 authorized branch and exact cutoff');
  await owner.command('thread.branch', threadId, { name: '拒绝复制私密', authorize: true, messageId: hidden.answer.id }, 403);
  await open(owner);
  await record(boundary.messageId).locator('[data-action="thread.branch"]').click();
  await $(actionSheet + ' [name=name]').fill('公开历史分支');
  await checkConsent(owner, report, actionSheet, 'thread.branch');
  const branch = await post(action(actionSheet, 'thread.branch'), 'thread.branch');
  const branchId = branch.result.branchThreadId;
  await active(branchId);
  const fork = await snapshot(branchId);
  assert.equal(branch.body.authorize, true);
  assert.deepEqual(fork.messages.map(row => row.origin[0].messageId), [original.messageId, original.answer.id, boundary.messageId]);
  assert.deepEqual(fork.sessions, []);
  assert.ok(!JSON.stringify(fork).includes(words.hidden));
  assert.ok(fork.branches.some(row => row.threadId === threadId));
  await shot('authorized-branch');
  const forked = await resume('C25 branch creates a separate session', sender, branchId);
  assert.ok(![handoff.session, compressed.session].includes(forked.session));
  await go(threadId);
  report.C25 = { status: 'PASS', chainId, recoveredChainId: recovered.chainId, handoff: accepted.handoffId,
    rejected: rejected.handoffId, summary: compression.summaryId, branchId, copied: fork.messages.length };
}
