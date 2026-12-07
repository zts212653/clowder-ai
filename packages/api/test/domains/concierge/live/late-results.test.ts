import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { MessageStore } from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { LiveLateResultNotices } from '../../../../src/domains/concierge/live/host/live-late-result-notices.js';
import { LiveResultReturn } from '../../../../src/domains/concierge/live/host/live-result-return.js';
import { LiveCompanionCall } from '../../../../src/domains/concierge/live/LiveCompanionCall.js';
import {
  persistLiveTranscriptItem,
  persistLiveUserText,
} from '../../../../src/domains/concierge/live/live-transcript.js';
import { adaptMessageStore } from '../../../helpers/message-from-fixtures.js';

describe('late-call-integration', () => {
  async function fixture(store: MessageStore, suffix: string) {
    const root = `root-${suffix}`;
    const turn = `turn-${suffix}`;
    const spoken: string[] = [];
    const notices: Array<{ refs: readonly string[]; text: string; id?: string }> = [];
    const call = await LiveCompanionCall.create({
      binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex61-sol'), callId: `call-${suffix}` },
      messageStore: store,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      verifyNativeBinding: async () => true,
      verifyCompanion: async () => true,
      publish() {},
    });
    const event = (method: string, item: object) => ({ method, params: { threadId: root, turnId: turn, item } });
    await call.ready(root, {
      submitText: async () => turn,
      submitContextAtBoundary: async (text, refs, kind, _signal, authorize, id) => {
        assert.equal(await authorize(), true);
        if (kind === 'late_result_notice') notices.push({ refs, text, id });
        return turn;
      },
      request: async (method, params) => {
        if (method === 'thread/realtime/start') {
          await call.observe({
            method: 'thread/realtime/started',
            params: { threadId: root, realtimeSessionId: `rtc-${suffix}` },
          });
          await call.observe({ method: 'thread/realtime/sdp', params: { threadId: root, sdp: 'answer' } });
        }
        if (method === 'thread/realtime/appendSpeech') spoken.push(String(params.text));
        if (method === 'thread/realtime/stop')
          await call.observe({ method: 'thread/realtime/closed', params: { threadId: root } });
        if (method === 'turn/interrupt')
          await call.observe({ method: 'turn/completed', params: { threadId: root, turn: { id: turn } } });
        return {};
      },
    });
    await call.observe({ method: 'turn/started', params: { threadId: root, turn: { id: turn } } });
    await call.start('synthetic-offer');
    return { call, spoken, notices, event };
  }

  test('actual Call wiring retains a corrected old result, recovers it on reentry, and speaks only a current natural reminder once', async () => {
    const store = adaptMessageStore(new MessageStore());
    const first = await fixture(store, 'one');
    const original = await first.call.sendText('Compare the old SOP and the new report', 'original');
    await first.call.observe(first.event('item/completed', { type: 'userMessage', clientId: original.messageId }));
    await first.call.observe(
      first.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'old-result' }),
    );
    await first.call.sendText('Correction: this is a different SOP; now switch topics', 'correction');
    await first.call.observe(
      first.event('item/completed', {
        type: 'agentMessage',
        phase: 'final_answer',
        id: 'old-result',
        text: 'ORIGINAL_EVIDENCE_BODY',
      }),
    );
    assert.deepEqual(first.spoken, []);
    const result = (await store.getByThread('home')).find((row) => row.content === 'ORIGINAL_EVIDENCE_BODY');
    assert.equal(
      result?.extra?.liveCompanion?.modality === 'result' &&
        result.extra.liveCompanion.returnProjection?.presentationEligibility,
      'deferred',
    );
    await first.call.stop();
    const second = await fixture(store, 'two');
    try {
      await second.call.onSafeBoundary('idle');
      await second.call.onSafeBoundary('idle');
      assert.equal(second.notices.length, 1);
      assert.ok(second.notices[0].refs.includes(`thread:home#${result?.id}`));
      assert.ok(
        !second.notices[0].text.includes('ORIGINAL_EVIDENCE_BODY'),
        'the native reminder reads canonical references, not a replayed body',
      );
      await second.call.observe(
        second.event('item/completed', { type: 'userMessage', clientId: second.notices[0].id }),
      );
      await second.call.observe(
        second.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'notice' }),
      );
      await second.call.observe(
        second.event('item/completed', {
          type: 'agentMessage',
          phase: 'final_answer',
          id: 'notice',
          text: '先前报告与所问 SOP 不同；原结果已保存在正文。',
        }),
      );
      assert.deepEqual(second.spoken, ['先前报告与所问 SOP 不同；原结果已保存在正文。']);
      await second.call.onSafeBoundary('idle');
      assert.equal(second.notices.length, 1, 'a committed reminder cannot reexecute or create repeated notices');
    } finally {
      await second.call.stop();
    }
    const third = await fixture(store, 'three');
    try {
      await third.call.onSafeBoundary('idle');
      assert.equal(third.notices.length, 0, 'a persisted reminder remains resolved after another reentry');
    } finally {
      await third.call.stop();
    }
  });
});

describe('late-notice-history', () => {
  async function fixture() {
    const catId = createCatId('codex61-sol');
    const scope = { userId: 'owner', threadId: 'home', catId, callId: 'old-call' };
    const store = adaptMessageStore(new MessageStore());
    const source = await persistLiveUserText(store, scope, 'compare old SOP and new report', 'source');
    const result = await persistLiveTranscriptItem(
      store,
      { ...scope, nativeThreadId: 'root', realtimeSessionId: 'rtc', nativeTurnId: 'turn' },
      {
        method: 'item/completed',
        params: {
          threadId: 'root',
          turnId: 'turn',
          item: { type: 'agentMessage', phase: 'final_answer', id: 'result', text: 'OLD RESULT BODY' },
        },
      },
      undefined,
      { presentationEligibility: 'deferred', requestRefs: [source.message.id] },
    );
    assert.ok(result);
    let current = true,
      epoch = 1;
    const notices: Array<{ text: string; refs: readonly string[] }> = [];
    const make = (callId = scope.callId) =>
      new LiveLateResultNotices({
        scope: { ...scope, callId },
        store,
        available: () => current,
        epoch: () => epoch,
        verify: async () => current,
        run: async (operation) => operation(),
        publish() {},
        client: () => ({
          request: async () => ({}),
          submitText: async () => 'unused',
          submitContextAtBoundary: async (text, refs, kind, _signal, authorize) => {
            assert.equal(kind, 'late_result_notice');
            assert.equal(await authorize(), true);
            notices.push({ text, refs });
            return 'reminder-turn';
          },
        }),
      });
    return {
      scope,
      store,
      source: source.message,
      result,
      notices,
      make,
      revoke: () => {
        current = false;
      },
      changeTopic: () => {
        epoch++;
      },
    };
  }

  test('a late result remains one Message projection across stop/reentry; only a ref-only notice is submitted once', async () => {
    const f = await fixture();
    const first = f.make();
    await first.record(f.result);
    await first.defer('turn', 'result', [f.source.id]);
    await first.defer('turn', 'result', [f.source.id]);
    assert.equal(
      (await f.store.getByThread('home')).filter((m) => m.extra?.systemInfo?.payload.phase === 'deferred').length,
      1,
    );
    first.close();
    const reentry = f.make('new-call');
    await reentry.recover();
    assert.equal(reentry.hasPending(), true);
    await reentry.atBoundary();
    await reentry.atBoundary();
    assert.equal(f.notices.length, 1);
    assert.ok(f.notices[0].refs[0].endsWith(`#${f.result.id}`));
    assert.doesNotMatch(f.notices[0].text, /OLD RESULT BODY/);
    assert.equal((await f.store.getById(f.result.id))?.content, 'OLD RESULT BODY');
    const reminder = await persistLiveTranscriptItem(
      f.store,
      {
        ...f.scope,
        callId: 'new-call',
        nativeThreadId: 'new-root',
        realtimeSessionId: 'new-rtc',
        nativeTurnId: 'reminder-turn',
      },
      {
        method: 'item/completed',
        params: {
          threadId: 'new-root',
          turnId: 'reminder-turn',
          item: {
            type: 'agentMessage',
            phase: 'final_answer',
            id: 'reminder',
            text: 'The earlier result is saved; it refers to a different report.',
          },
        },
      },
      undefined,
      { presentationEligibility: 'current', requestRefs: f.notices[0].refs, reminderForMessageIds: [f.result.id] },
    );
    assert.ok(reminder);
    await reentry.record(reminder);
    reentry.close();
    const third = f.make('third-call');
    await third.recover();
    assert.equal(
      third.hasPending(),
      false,
      'input acknowledgement alone never closes a pending reply; the committed reminder does',
    );
    third.close();
  });

  test('missing source, revocation during lookup, and closed broker cannot submit late work or expose its body', async () => {
    const f = await fixture();
    const broker = f.make();
    await broker.record(f.result);
    await broker.defer('turn', 'result', ['foreign#source']);
    assert.equal(broker.hasPending(), false);
    await broker.defer('turn', 'result', [f.source.id]);
    const get = f.store.getById.bind(f.store);
    Object.defineProperty(f.store, 'getById', {
      value: async (id: string) => {
        f.revoke();
        return get(id);
      },
    });
    await broker.atBoundary();
    assert.equal(f.notices.length, 0);
    broker.close();
    await broker.atBoundary();
    assert.equal(f.notices.length, 0);
  });
});

describe('late-result', () => {
  function fixture() {
    const spoken: string[] = [];
    const deferred: Array<{ turnId: string; itemId: string; sourceRefs: readonly string[] }> = [];
    const deps = {
      client: () => native,
      threadId: () => 'native',
      realtimeSessionId: () => 'rtc',
      available: () => true,
      verifyCompanion: async () => true,
      handed() {},
      defer: (turnId: string, itemId: string, sourceRefs: readonly string[]) => {
        deferred.push({ turnId, itemId, sourceRefs });
      },
    };
    const r = new LiveResultReturn(deps);
    const native = {
      submitText: async () => 'turn',
      submitContextAtBoundary: async (
        _text: string,
        _refs: readonly string[],
        _kind: string,
        _signal: AbortSignal,
        _authorize: () => Promise<boolean>,
        id?: string,
      ) => {
        return id ?? 'turn';
      },
      request: async (_method: string, params: Record<string, unknown>) => {
        spoken.push(String(params.text));
        return {};
      },
    };
    const client = r.bind(native);
    const event = (method: string, item: Record<string, unknown>) => ({
      method,
      params: { threadId: 'native', turnId: 'turn', item },
    });
    return { r, client, spoken, deferred, event };
  }

  test('a topic change defers the original sourced result once without speaking its old body', async () => {
    const f = fixture();
    f.r.ownerChanged();
    await f.client.submitText('Compare the old SOP and new report', 'owner-source');
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'owner-source' }), 'turn');
    f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'old-result' }), 'turn');
    f.r.ownerChanged();
    const result = f.event('item/completed', {
      type: 'agentMessage',
      phase: 'final_answer',
      id: 'old-result',
      text: 'OLD BODY',
    });
    await f.r.present(result, 'turn');
    await f.r.present(result, 'turn');
    assert.deepEqual(f.spoken, []);
    assert.deepEqual(f.deferred, [{ turnId: 'turn', itemId: 'old-result', sourceRefs: ['owner-source'] }]);
    f.r.close();
  });

  test('a current source-referenced late reminder can speak; a further correction retires it without creating another late reminder', async () => {
    const f = fixture();
    f.r.ownerChanged();
    const id = await f.client.submitContextAtBoundary?.(
      'Read the saved result and current corrections; remind only if relevant',
      ['home#original', 'home#saved-result'],
      'late_result_notice',
      new AbortController().signal,
      async () => true,
    );
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: id }), 'turn');
    f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'reminder' }), 'turn');
    await f.r.present(
      f.event('item/completed', {
        type: 'agentMessage',
        phase: 'final_answer',
        id: 'reminder',
        text: 'The earlier comparison is saved; it concerns a different SOP.',
      }),
      'turn',
    );
    assert.equal(f.spoken.length, 1);
    const id2 = await f.client.submitContextAtBoundary?.(
      'Another saved result',
      ['home#another-result'],
      'late_result_notice',
      new AbortController().signal,
      async () => true,
    );
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: id2 }), 'turn');
    f.r.observe(
      f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'retired-reminder' }),
      'turn',
    );
    f.r.ownerChanged();
    await f.r.present(
      f.event('item/completed', {
        type: 'agentMessage',
        phase: 'final_answer',
        id: 'retired-reminder',
        text: 'SUPERSEDED BODY',
      }),
      'turn',
    );
    assert.equal(f.spoken.length, 1);
    assert.equal(f.deferred.length, 0);
    f.r.close();
  });

  test('an unqualified page result cannot borrow the preceding owner request when topics change', async () => {
    const f = fixture();
    f.r.ownerChanged();
    await f.client.submitText('Owner question A', 'source-A');
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'source-A' }), 'turn');
    const pageId = await f.client.submitContextAtBoundary?.(
      'Read the page result',
      ['page-result'],
      'page_action_result',
      new AbortController().signal,
      async () => true,
    );
    f.r.ownerChanged();
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: pageId }), 'turn');
    f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'page-answer' }), 'turn');
    const answer = f.event('item/completed', {
      type: 'agentMessage',
      phase: 'final_answer',
      id: 'page-answer',
      text: 'The previous page result',
    });
    assert.equal(f.r.projection(answer, 'turn'), undefined, 'page context is not an original human request');
    await f.r.present(answer, 'turn');
    assert.deepEqual(f.deferred, []);
    assert.deepEqual(f.spoken, [], 'a later topic does not receive the old page answer');
    f.r.close();
  });

  for (const replay of ['adjacent', 'out-of-order'] as const) {
    test(`${replay} consumed-input replay cannot change the latest owner qualification`, async () => {
      const f = fixture();
      f.r.ownerChanged();
      await f.client.submitText('Owner question A', 'source-A');
      f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'source-A' }), 'turn');
      if (replay === 'out-of-order') {
        f.r.ownerChanged();
        await f.client.submitText('Owner question B', 'source-B');
        f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'source-B' }), 'turn');
      }
      f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'source-A' }), 'turn');
      f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'current' }), 'turn');
      const answer = f.event('item/completed', {
        type: 'agentMessage',
        phase: 'final_answer',
        id: 'current',
        text: 'Current answer',
      });
      assert.deepEqual(f.r.projection(answer, 'turn'), {
        presentationEligibility: 'current',
        requestRefs: [replay === 'out-of-order' ? 'source-B' : 'source-A'],
      });
      await f.r.present(answer, 'turn');
      assert.deepEqual(f.spoken, ['Current answer']);
      assert.deepEqual(f.deferred, []);
      f.r.close();
    });
  }

  test('unknown provider input clears owner attribution instead of inheriting the latest request', async () => {
    const f = fixture();
    f.r.ownerChanged();
    await f.client.submitText('Owner question A', 'source-A');
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'source-A' }), 'turn');
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: 'unknown' }), 'turn');
    f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'unknown-answer' }), 'turn');
    assert.equal(f.r.projection(f.event('item/completed', { id: 'unknown-answer' }), 'turn'), undefined);
    f.r.close();
  });

  test('an aborted reminder cannot publish a result projection or submit speech', async () => {
    const f = fixture();
    const controller = new AbortController();
    f.r.ownerChanged();
    const id = await f.client.submitContextAtBoundary?.(
      'Read the current saved result',
      ['home#saved-result'],
      'late_result_notice',
      controller.signal,
      async () => true,
    );
    f.r.observe(f.event('item/completed', { type: 'userMessage', clientId: id }), 'turn');
    f.r.observe(f.event('item/started', { type: 'agentMessage', phase: 'final_answer', id: 'aborted-answer' }), 'turn');
    controller.abort();
    const answer = f.event('item/completed', {
      type: 'agentMessage',
      phase: 'final_answer',
      id: 'aborted-answer',
      text: 'Aborted answer',
    });
    assert.equal(f.r.projection(answer, 'turn'), undefined);
    await f.r.present(answer, 'turn');
    assert.deepEqual(f.spoken, []);
    assert.deepEqual(f.deferred, []);
    f.r.close();
  });
});
