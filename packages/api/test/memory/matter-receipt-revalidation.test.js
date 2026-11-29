import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { headers, matterCallbackFixture, source } from '../helpers/matter-callback-fixture.js';

describe('F332 matter readReceipt revalidation: append vs correction vs retire vs permission loss', () => {
  let fixture;
  let seq = 0;

  beforeEach(async () => {
    fixture = await matterCallbackFixture();
  });

  afterEach(async () => {
    await fixture.app.close();
    await fixture.evidenceStore.close();
  });

  const write = async (input, caller = 'call-a') => {
    const response = await fixture.app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers(caller),
      payload: { requestId: `receipt-reval-${++seq}`, ...input },
    });
    assert.ok(response.statusCode < 300, response.body);
    return response.json();
  };

  const readMatter = async (matterId, caller = 'call-b', query = '') => {
    const response = await fixture.app.inject({
      url: `/api/callbacks/memory-matters/${matterId}${query}`,
      headers: headers(caller),
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };

  const listCues = async (threadId, invocationId = 'call-b') => {
    const response = await fixture.app.inject({
      url: `/api/threads/${threadId}/invocations/${invocationId}/memory-cues`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().cues;
  };

  const expandCue = async (threadId, cueId, invocationId = 'call-b', catId = 'codex61-sol') => {
    const response = await fixture.app.inject({
      url: `/api/threads/${threadId}/invocations/${invocationId}/memory-cues/${cueId}/matter?catId=${catId}`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };

  it('keeps readReceipt current when new entries are appended or only the page title is updated', async () => {
    const { threadA, threadB, messageStore } = fixture;
    const created = await write({
      operation: 'create',
      title: 'RSI 总指挥账本',
      description: '跨卡提速实验与阶段进展记录。',
      summary: '首轮八卡 81.09s 基线已核实。',
      sources: [{ threadId: threadA.id }],
    });
    const matterId = created.matter.matterId;

    // Cat B reads revision 1 (1 summary entry)
    const initialRead = await readMatter(matterId, 'call-b');
    assert.equal(initialRead.matter.revision, 1);
    assert.equal(initialRead.entries.length, 1);

    // Another cat appends two new entries -> revision 2 and 3
    const extraMsg = messageStore.append({
      from: { kind: 'user', userId: 'owner-a' },
      userId: 'owner-a',
      threadId: threadA.id,
      content: 'Appended progress note',
      mentions: [],
      timestamp: 2000,
    });
    await write({
      operation: 'append',
      matterId,
      expectedRevision: 1,
      summary: '第二轮追加进展。',
      sources: [{ threadId: threadA.id, messageId: extraMsg.id }],
    });
    const appended3 = await write({
      operation: 'append',
      matterId,
      expectedRevision: 2,
      summary: '第三轮追加进展。',
      sources: [{ threadId: threadA.id }],
    });
    assert.equal(appended3.matter.revision, 3);

    // Receipt stays 'current' with pageUpdated, preserving the exact 1 entry & revision 1 read at the time
    const cuesAfterAppend = await listCues(threadB.id);
    assert.equal(cuesAfterAppend.length, 1);
    assert.deepEqual(cuesAfterAppend[0].matterRead, {
      status: 'current',
      matterId,
      title: 'RSI 总指挥账本',
      messageCount: 0,
      summaryCount: 1,
      pageUpdated: true,
    });

    const expandedAfterAppend = await expandCue(threadB.id, cuesAfterAppend[0].cueId);
    assert.equal(expandedAfterAppend.status, 'current');
    assert.equal(expandedAfterAppend.latestRevision, 3);
    assert.equal(expandedAfterAppend.page.matter.revision, 1);
    assert.equal(expandedAfterAppend.page.entries.length, 1);
    assert.equal(expandedAfterAppend.page.entries[0].summary, '首轮八卡 81.09s 基线已核实。');

    // Correcting a later-appended entry that Cat B never read also keeps Cat B's receipt current
    const latestPage = await readMatter(matterId, 'call-a');
    const unreadEntry = latestPage.entries.find((e) => e.summary === '第三轮追加进展。');
    await write({
      operation: 'correct',
      matterId,
      expectedRevision: 3,
      entryId: unreadEntry.entryId,
      summary: '第三轮追加进展（修订数字）。',
      source: { threadId: threadA.id },
    });

    // Title-only edit (description unchanged) also stays current and exposes the updated recognizable title
    await write({
      operation: 'edit',
      matterId,
      expectedRevision: 4,
      title: 'RSI 总指挥账本（阶段二）',
      description: '跨卡提速实验与阶段进展记录。',
    });

    const cuesAfterTitleEdit = await listCues(threadB.id);
    assert.deepEqual(cuesAfterTitleEdit[0].matterRead, {
      status: 'current',
      matterId,
      title: 'RSI 总指挥账本（阶段二）',
      messageCount: 0,
      summaryCount: 1,
      pageUpdated: true,
    });
  });

  it('marks readReceipt changed (with page title) when a read entry or page description is corrected', async () => {
    const { threadA, threadB, original, correction } = fixture;

    // Case A: verbatim quotation entry superseded by correction -> changed (even if status check runs per-entry)
    const quoteMatter = await write({
      operation: 'create',
      title: '原话引用账本',
      description: '固定说明',
      sources: [source(original)],
    });
    const quoteMatterId = quoteMatter.matter.matterId;
    const quoteRead = await readMatter(quoteMatterId, 'call-b');
    await write({
      operation: 'correct',
      matterId: quoteMatterId,
      expectedRevision: 1,
      entryId: quoteRead.entries[0].entryId,
      source: source(correction),
    });

    // Case B: summary entry retired -> changed
    const summaryMatter = await write({
      operation: 'create',
      title: '归纳条目账本',
      description: '独立语境说明',
      summary: '当时读过的归纳',
      sources: [{ threadId: threadA.id }],
    });
    const summaryMatterId = summaryMatter.matter.matterId;
    const summaryRead = await readMatter(summaryMatterId, 'call-b');
    await write({
      operation: 'append',
      matterId: summaryMatterId,
      expectedRevision: 1,
      summary: '保留的另一条归纳',
      sources: [{ threadId: threadA.id }],
    });
    await write({
      operation: 'retire_entry',
      matterId: summaryMatterId,
      expectedRevision: 2,
      entryId: summaryRead.entries[0].entryId,
    });

    // Case C: page description edited -> changed (never substitutes new description into old reply)
    const descMatter = await write({
      operation: 'create',
      title: '语境说明账本',
      description: '旧适用范围：仅社区管理',
      summary: '不变的条目归纳',
      sources: [{ threadId: threadA.id }],
    });
    const descMatterId = descMatter.matter.matterId;
    await readMatter(descMatterId, 'call-b');
    await write({
      operation: 'edit',
      matterId: descMatterId,
      expectedRevision: 1,
      title: '语境说明账本',
      description: '新适用范围：工程线程同样适用',
    });

    const cues = await listCues(threadB.id);
    const byMatter = new Map(cues.map((cue) => [cue.matterRead.matterId, cue]));

    assert.deepEqual(byMatter.get(quoteMatterId).matterRead, {
      status: 'changed',
      matterId: quoteMatterId,
      title: '原话引用账本',
    });
    assert.deepEqual(await expandCue(threadB.id, byMatter.get(quoteMatterId).cueId), {
      status: 'changed',
      title: '原话引用账本',
    });

    assert.deepEqual(byMatter.get(summaryMatterId).matterRead, {
      status: 'changed',
      matterId: summaryMatterId,
      title: '归纳条目账本',
    });

    assert.deepEqual(byMatter.get(descMatterId).matterRead, {
      status: 'changed',
      matterId: descMatterId,
      title: '语境说明账本',
    });
  });

  it('marks readReceipt changed with retired status and page title when the whole page is retired', async () => {
    const { threadA, threadB } = fixture;
    const created = await write({
      operation: 'create',
      title: '阶段排单旧页',
      summary: '旧排单结论',
      sources: [{ threadId: threadA.id }],
    });
    const matterId = created.matter.matterId;
    await readMatter(matterId, 'call-b');

    await fixture.matterMemoryService.write(
      { userId: 'owner-a', viewer: { type: 'user' } },
      {
        operation: 'retire',
        requestId: 'retire-whole-page',
        matterId,
        expectedRevision: 1,
      },
    );

    const cues = await listCues(threadB.id);
    assert.equal(cues.length, 1);
    assert.deepEqual(cues[0].matterRead, {
      status: 'changed',
      matterId,
      title: '阶段排单旧页',
      matterStatus: 'retired',
    });
    assert.deepEqual(await expandCue(threadB.id, cues[0].cueId), {
      status: 'changed',
      title: '阶段排单旧页',
      matterStatus: 'retired',
    });
  });

  it('returns not_available without leaking title or matterId when read permissions are lost', async () => {
    const { threadB, original, messageStore } = fixture;
    const secretMsg = messageStore.append({
      from: { kind: 'user', userId: 'owner-a' },
      userId: 'owner-a',
      threadId: original.threadId,
      content: 'Soon to be whispered',
      mentions: [],
      timestamp: 3000,
    });
    const created = await write({
      operation: 'create',
      title: '绝密不外泄标题',
      sources: [source(secretMsg)],
    });
    const matterId = created.matter.matterId;
    await readMatter(matterId, 'call-b');

    // Restrict source visibility so codex61-sol (call-b) can no longer read it
    secretMsg.visibility = 'whisper';
    secretMsg.whisperTo = ['codex-astra'];

    const cues = await listCues(threadB.id);
    assert.equal(cues.length, 1);
    assert.deepEqual(cues[0].matterRead, { status: 'not_available' });
    assert.equal(cues[0].sourceAnchor, '');
    assert.equal(JSON.stringify(cues).includes('绝密不外泄标题'), false);
    assert.equal(JSON.stringify(cues).includes(matterId), false);

    const expanded = await expandCue(threadB.id, cues[0].cueId);
    assert.deepEqual(expanded, { status: 'not_available' });
  });
});
