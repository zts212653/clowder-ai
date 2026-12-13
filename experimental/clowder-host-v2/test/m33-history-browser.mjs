// node test/m33-history-browser.mjs m33-xxx
// Supply a clean, already-running carriers instance and SPIKE_EVIDENCE=m33/<run>.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { exercise } from './m33-history-harness.mjs';
import { editsAndExport, sessionsAndBranch } from './m33-history-actions.mjs';

await exercise(async ({ owner, viewer, report, phase, until, receipts, sha }) => {
  const { page, $, message, post, view, shot, close } = owner;
  const nonce = () => randomBytes(5).toString('hex');
  const words = { first: 'OPEN-' + nonce(), block: 'BLOCK-' + nonce(), tail: 'TAIL-' + nonce(),
    hidden: 'PRIVATE-' + nonce(), full: 'NOTE-' + nonce() };
  phase('Fresh owner and two independent Codex members');
  const empty = await view();
  assert.equal(empty.projects.length + empty.teams.length, 0);
  assert.equal(empty.thread, null);
  const profile = await until(async () => {
    const providers = await owner.api('providers');
    const codex = providers.find(row => row.id === 'codex');
    const available = codex?.accounts.find(a => a.available && a.accountId === 'native' && a.carrier === 'cli');
    const clients = providers.filter(p => p.carrier !== 'mcp');
    if (!available || clients.some(row => row.probing)) return;
    const cards = await $('#providers .client').evaluateAll(nodes => nodes.map(node => ({
      id: node.dataset.id, enabled: !node.querySelector('input[type=checkbox]').disabled,
    })));
    if (cards.length === clients.length && clients.every(p => cards.some(c => c.id === p.id && c.enabled === !!p.available))) {
      return available;
    }
  }, 'official Codex CLI profile', 110);
  const account = JSON.stringify([profile.carrier, profile.accountId]);
  const selected = $('#providers .client[data-id=codex]');
  await selected.locator('[name=name]').waitFor();
  for (const box of await $('#providers .client:not([data-id=codex]) input[type=checkbox]:enabled').all()) await box.uncheck();
  await selected.locator('input[type=checkbox]').check();
  if (await selected.locator('[name=accountId]').inputValue() !== account) {
    await selected.locator('details summary').click();
    await selected.locator('[name=accountId]').selectOption(account);
  }
  await $('#name').fill('历史与交接 ' + nonce());
  await selected.locator('[name=name]').fill('澄江');
  await shot('clean-codex');
  const created = await post($('#create'), 'project.create');
  const { threadId, projectId, teamId } = created.result;
  assert.equal(created.body.members.length, 1);
  const sender = created.body.members[0].id;
  const active = id => $('#projects [data-thread="' + id + '"][aria-current=page]').waitFor();
  const go = async id => { await $('#projects [data-thread="' + id + '"]').click(); await active(id); };
  await active(threadId);
  await $('#members-open').click();
  await $('#member-add').click();
  await $('#member-form [name=provider]').selectOption('codex');
  await $('#member-form [name=accountId]').selectOption(account);
  await $('#member-form [name=name]').fill('清泉');
  const added = await post($('#member-save'), 'member.add');
  const receiver = added.result.memberId;
  await $('#members-dialog [data-member="' + receiver + '"]').waitFor();
  await close('members-dialog');
  const snapshot = async (id = threadId) => (await view(id)).thread;
  const team = await snapshot();
  assert.deepEqual(team.members.map(m => m.id), [sender, receiver]);
  assert.ok(team.members.every(m => m.provider === 'codex' && m.carrier === profile.carrier && m.accountId === profile.accountId));
  assert.notEqual(sender, receiver);
  await $('#new-thread').click();
  await $('#thread-name').fill('选择性转发目的地');
  const createdTarget = await post($('#thread-form [data-primary]'), 'thread.create');
  const target = createdTarget.result.threadId;
  await active(target);
  await go(threadId);
  report.scopeIds = { teamId, projectId, threadId, target, sender, receiver };

  async function send(text, recipient, { privateTo, thread = threadId } = {}) {
    await active(thread);
    const privacy = $('#private-to');
    if (await privacy.inputValue() !== (privateTo || '')) await privacy.selectOption(privateTo || '');
    if (!privateTo) {
      await $('#mode').selectOption(recipient ? 'group' : 'note');
      if (recipient) {
        await $('#targets [data-member="' + recipient + '"] input').check();
        for (const id of [sender, receiver].filter(id => id !== recipient)) {
          await $('#targets [data-member="' + id + '"] input').uncheck();
        }
      }
    }
    await $('#text').fill(text);
    if (privateTo) {
      assert.ok(await $('#targets').isHidden() && await $('#discuss').isHidden());
      await shot('private-confirmation');
    }
    const { body, result } = await post($('#send'), 'message.send');
    assert.equal(body.threadId, thread);
    assert.equal(body.privateTo, privateTo);
    assert.deepEqual(body.targets, recipient ? [recipient] : []);
    assert.equal(body.text, text);
    await message(result.messageId).waitFor();
    await page.waitForFunction(() => document.querySelector('#text').value === '');
    return result;
  }

  async function round(stage, text, recipient, options = {}) {
    phase(stage);
    const { turnId, messageId } = await send(text, recipient, options);
    const answer = await until(async () => {
      const thread = await snapshot(options.thread);
      const rows = thread.messages.filter(m => m.turnId === turnId && m.role === 'assistant');
      if (rows.length === 1 && !['running','queued','backoff'].includes(rows[0].status)) return rows[0];
    }, stage + ' settled', 210);
    const proof = { stage, turnId, messageId, responseId: answer.id, memberId: answer.memberId,
      status: answer.status, model: answer.model, modelEvidence: answer.modelSource, textDigest: sha(answer.text) };
    report.native.push(proof);
    assert.equal(answer.status, 'completed', stage + ' ended as ' + answer.status);
    assert.equal(answer.memberId, recipient);
    assert.equal(answer.sourceId, messageId);
    assert.equal(answer.privateTo, options.privateTo);
    await $('#messages [data-message="' + answer.id + '"][data-status=completed]').waitFor();
    const events = receipts().filter(event => event.turnId === turnId && event.deliveryId === answer.id);
    const bindings = events.filter(row => row.kind === 'session.bound');
    const prompts = events.filter(row => ['native.prompt-sent','native.turn'].includes(row.kind));
    const context = events.find(row => row.kind === 'agent.context');
    assert.equal(bindings.length, 1);
    assert.equal(prompts.length, 1);
    const worker = events.find(row => row.kind === 'native.spawn' && row.pid === prompts[0].pid);
    const bound = bindings[0];
    assert.ok(worker?.pid > 0 && worker.pid !== report.hostPid && worker.provider === 'codex');
    assert.ok(bound.memberId === recipient && bound.accountId === profile.accountId && bound.carrier === profile.carrier);
    assert.ok(context && bound.nativeId && bound.sha256);
    const session = sha(bound.nativeId);
    const resume = context.sources.some(item => item.kind === 'resume');
    Object.assign(proof, { sessionDigest: session, resumed: bound.resumed, packageSHA256: bound.sha256,
      pid: worker.pid, contextResume: resume });
    assert.ok(!JSON.stringify(await snapshot(options.thread)).includes(bound.nativeId), 'Native identifier exposed');
    return { answer, turnId, messageId, session, resumed: bound.resumed, resume };
  }

  const original = await round('C26 real response with one fenced block',
    '不用工具。请严格输出如下三部分，第一行仅写公开编号 ' + words.first +
    '，第二部分写一个标准 Markdown 三反引号 js 代码块，块内只有 const id = "' + words.block +
    '"; 这一行。最后单独一行写 ' + words.tail + '。不加说明。', sender);
  assert.ok(original.answer.text.includes(words.first) && original.answer.text.includes(words.tail));
  assert.equal(original.answer.blocks.length, 1);
  assert.ok(original.answer.blocks[0].text.includes(words.block));
  assert.equal(original.resumed, false);
  await message(original.answer.id).locator('pre code').first().waitFor();
  await shot('public-response');

  phase('C24 distinct viewer and explicit private target');
  const guestId = (await viewer.view()).userId;
  assert.ok(guestId && guestId !== empty.userId);
  await owner.command('access.grant', threadId, { grantee: guestId });
  await viewer.open();
  await viewer.message(original.answer.id).waitFor();
  await viewer.$('#read-only').waitFor();
  assert.ok(await viewer.$('#compose').isHidden());
  const before = await viewer.view(threadId);
  await owner.command('message.send', threadId, { privateTo: 'absent', targets: ['absent'], text: '拒绝降级' }, 400);
  await owner.command('message.send', threadId, { privateTo: sender, targets: [sender], text: '@all 不可覆盖' }, 400);
  assert.equal((await snapshot()).turns.length, 1);
  const hidden = await round('C24 private delivery', '请只原样回复 ' + words.hidden + '，不要调用工具。', sender, { privateTo: sender });
  assert.notEqual(hidden.session, original.session);
  assert.ok(!hidden.resumed && hidden.answer.text.includes(words.hidden));
  assert.ok(await message(hidden.answer.id).locator('.message-meta').isVisible());
  const after = await viewer.view(threadId);
  assert.equal(sha(JSON.stringify(after)), sha(JSON.stringify(before)), 'Reader projection or SSE cursor changed on private work');
  assert.ok(!(await viewer.$('body').innerText()).includes(words.hidden));
  const ownerView = await view(threadId);
  assert.ok(!JSON.stringify([ownerView.inbox, ownerView.projects, ownerView.thread.sessions, ownerView.thread.summaries])
    .includes(words.hidden));
  assert.equal(ownerView.thread.sessions.length, 1);
  await shot('private-reply');
  await viewer.$('#history-open').click();
  await viewer.record(original.answer.id).waitFor();
  assert.equal(await viewer.$('#history-dialog [data-view=sessions],#history-dialog [data-view=trash]').count(), 0);
  assert.equal(await viewer.record(hidden.messageId).count(), 0);
  await viewer.shot('public-only');
  const visible = await viewer.post(viewer.action('#history-dialog', 'archive.export'), 'export', 'archive');
  assert.ok(visible.result.text.includes(words.first) && !visible.result.text.includes(words.hidden));
  await viewer.$('#export-dialog .archive-preview').waitFor();
  await viewer.shot('reader-export');
  await viewer.close('export-dialog');
  await viewer.$('#history-query').fill(words.hidden);
  const search = await viewer.post(viewer.action('#history-dialog', 'archive.search'), 'search', 'archive');
  assert.deepEqual(search.result.messages, []);
  await viewer.record(original.answer.id).waitFor({ state: 'detached' });
  await viewer.close('history-dialog');
  const privateItem = { messageId: hidden.messageId, kind: 'message' };
  for (const type of ['selection','export']) await viewer.archive(type, threadId, { items: [privateItem] }, 403);
  await viewer.archive('locate', threadId, { messageId: hidden.answer.id }, 403);
  await viewer.command('session.import', threadId, { memberId: sender }, 403);
  await owner.command('message.forward', threadId, { targetThreadId: target, authorize: true, items: [privateItem] }, 403);
  await owner.command('message.send', threadId, { text: '禁止跨私密引用', references: [hidden.messageId], targets: [receiver] }, 403);
  await $('#private-to').selectOption(receiver);
  await message(hidden.answer.id).getByRole('button', { name: /^(引用|Quote)$/ }).click();
  await $('#error:not([hidden])').waitFor();
  assert.equal(await $('#sources [data-reference]').count(), 0);
  await shot('private-reference-denied');
  await $('#private-to').selectOption('');
  await owner.command('access.revoke', threadId, { grantee: guestId });
  await viewer.$('#chat').waitFor({ state: 'hidden' });
  await viewer.view(threadId, 403);
  await viewer.archive('export', threadId, {}, 403);
  await viewer.shot('revoked');
  report.C24 = { status: 'PASS', viewerCursor: after.cursor, isolatedSession: true, revoked: true };

  const args = { owner, report, phase, until, snapshot, go, active, send, round,
    sender, receiver, threadId, target, original, hidden, words, sha };
  const boundary = await editsAndExport(args);
  await sessionsAndBranch({ ...args, boundary });
  assert.equal(report.native.length, 6);
  await owner.open(true);
  await active(threadId);
  assert.equal((await snapshot()).queue.items.length, 0);
  assert.equal((await snapshot()).messages.filter(row => row.role === 'assistant').length, 5);
  await shot('settled-after-reload');
});
