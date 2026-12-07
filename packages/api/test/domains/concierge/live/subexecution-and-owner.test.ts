import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createCatId, resolveProviderSemanticMessage } from '@cat-cafe/shared';
import sharp from 'sharp';
import { type CodexSubexecutionEvent } from '../../../../src/domains/cats/services/agents/providers/CodexSubexecutionIdentity.js';
import { createCodexSubexecutionTracker } from '../../../../src/domains/cats/services/agents/providers/CodexSubexecutionTracker.js';
import { MessageStore } from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { LiveCompanionCall } from '../../../../src/domains/concierge/live/LiveCompanionCall.js';
import {
  readLiveCompanionWorkCandidates as read,
  resolveLiveCompanionWorkPublication as resolve_2,
} from '../../../../src/domains/concierge/live/work/live-companion-work.js';
import { createLiveReviewFixture } from '../../../helpers/artifact-review-live-fixture.js';
import { voiceEnvelope } from '../../../helpers/f317-ns-reg-live.js';

describe('subexecution', () => {
  async function fixture(start = true) {
    const store = new MessageStore();
    let current = true;
    const call = await LiveCompanionCall.create({
      binding: { userId: 'owner', threadId: 'home', catId: createCatId('codex61-sol'), callId: 'call' },
      messageStore: store,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      verifyNativeBinding: async () => true,
      verifyCompanion: async () => current,
      publish() {},
    });
    await call.ready('root', {
      submitText: async () => 'turn-root',
      request: async (method) => {
        if (method === 'thread/realtime/start') {
          await call.observe({
            method: 'thread/realtime/started',
            params: { threadId: 'root', realtimeSessionId: 'voice' },
          });
          await call.observe({ method: 'thread/realtime/sdp', params: { threadId: 'root', sdp: 'answer' } });
        }
        if (method === 'thread/realtime/stop')
          await call.observe({ method: 'thread/realtime/closed', params: { threadId: 'root' } });
        if (method === 'turn/interrupt')
          await call.observe({ method: 'turn/completed', params: { threadId: 'root', turn: { id: 'turn-root' } } });
        return {};
      },
    });
    await call.observe({ method: 'turn/started', params: { threadId: 'root', turn: { id: 'turn-root' } } });
    if (start) await call.start('offer');
    const receiver = call as LiveCompanionCall & { observeSubexecution?(event: CodexSubexecutionEvent): Promise<void> };
    return {
      call,
      store,
      revoke: () => {
        current = false;
      },
      observe: async (event: CodexSubexecutionEvent) => {
        if (receiver.observeSubexecution) await receiver.observeSubexecution(event);
        else await call.observe(event);
      },
    };
  }

  function child(stage: CodexSubexecutionEvent['stage'], time: number): CodexSubexecutionEvent {
    return {
      type: 'app_server.subexecution',
      event_id: `child-${stage}`,
      occurred_at: time,
      stage,
      subexecution_id: 'child',
      root_execution_id: 'root',
      parent_execution_id: 'root',
      root_turn_id: 'turn-root',
      parent_turn_id: 'turn-root',
      agent_path: '/root/reader',
      depth: 1,
      ...(stage !== 'started' ? { turn_id: 'turn-child' } : {}),
      ...(stage === 'message'
        ? { content: '仅根据父给出的两份材料，发现它们不是同一事项。', message_phase: 'final_answer' as const }
        : {}),
    };
  }

  test('Live durably records trusted child identity, native request, unknown time then actual terminal elapsed time', async () => {
    const f = await fixture();
    try {
      await f.observe(child('started', 1000));
      const later = await f.call.sendText('A separate follow-up', 'request-later');
      await f.observe(child('message', 1250));
      await f.observe(child('completed', 1500));
      await f.observe(child('completed', 1500));
      const messages = (await f.store.getByThread('home')).filter(
        (m) => m.metadata?.subexecutionEvents?.[0]?.kind === 'subexecution',
      );
      assert.equal(messages.length, 3, 'native subexecution facts must survive before the long root call ends');
      assert.deepEqual(
        messages.map((m) => m.metadata?.subexecutionEvents?.[0]?.stage),
        ['started', 'message', 'completed'],
      );
      assert.match(messages[0].content, /root\/turn-root/);
      assert.ok(
        messages.every((m) => !m.content.includes(`thread:home#${later.messageId}`)),
        'a later root input must not retrospectively become the admitted child request',
      );
      assert.match(messages[0].content, /未知/);
      assert.match(messages[2].content, /500/);
      assert.match(messages[2].content, /家内工具.*(受限|不可用)/);
      assert.ok(f.call.acceptsInput(), 'child completed never ends the root call');
      assert.equal(messages[1].metadata?.subexecutionEvents?.[0]?.kind, 'subexecution');
    } finally {
      await f.call.stop();
    }
  });

  test('foreign roots, missing start, revocation and post-stop child events cannot create Live records', async () => {
    const f = await fixture();
    await f.observe({ ...child('started', 1000), root_execution_id: 'foreign' });
    await f.observe(child('completed', 1500));
    assert.equal((await f.store.getByThread('home')).length, 0);
    f.revoke();
    await f.observe(child('started', 2000));
    assert.equal((await f.store.getByThread('home')).length, 0);
    await f.call.stop();
    await f.observe(child('message', 2500));
    assert.equal((await f.store.getByThread('home')).length, 0);
  });

  test('child records point to the acknowledged durable owner request and each resumed turn has its own end', async () => {
    const f = await fixture();
    try {
      const receipt = await f.call.sendText('Compare the two supplied reports', 'request-one');
      await f.observe(child('started', 1000));
      await f.observe(child('failed', 1500));
      await f.observe({ ...child('started', 2000), event_id: 'resume-two', turn_id: 'turn-child-2' });
      await f.observe({ ...child('message', 2250), event_id: 'result-two', turn_id: 'turn-child-2' });
      await f.observe({ ...child('interrupted', 2500), event_id: 'end-two', turn_id: 'turn-child-2' });
      const messages = (await f.store.getByThread('home')).filter(
        (m) => m.metadata?.subexecutionEvents?.[0]?.kind === 'subexecution',
      );
      assert.equal(messages.length, 5);
      assert.ok(
        messages.every((m) => m.content.includes(`thread:home#${receipt.messageId}`)),
        'root RPC receipt must bind the actual persisted request',
      );
      assert.match(messages[4].content, /开始：2000；结束：2500；耗时：500ms/);
      assert.ok(f.call.acceptsInput());
    } finally {
      await f.call.stop();
    }
  });

  test('concurrent replay commits and publishes one child fact', async () => {
    const f = await fixture();
    try {
      await Promise.all([f.observe(child('started', 1000)), f.observe(child('started', 1000))]);
      assert.equal((await f.store.getByThread('home')).length, 1);
      await f.observe({ ...child('started', 2000), event_id: 'root-alias', subexecution_id: 'root' });
      assert.equal((await f.store.getByThread('home')).length, 1);
    } finally {
      await f.call.stop();
    }
  });

  test('an admitted child before the media connection is ready is recorded without a second execution', async () => {
    const f = await fixture(false);
    try {
      await f.observe(child('started', 1000));
      assert.equal((await f.store.getByThread('home')).length, 1);
      await f.call.start('offer');
      await f.observe(child('started', 1000));
      assert.equal((await f.store.getByThread('home')).length, 1);
    } finally {
      await f.call.stop();
    }
  });

  test('standalone Live usage records remain visible under the existing history suppression policy', async () => {
    const f = await fixture();
    try {
      await f.observe(child('started', 1000));
      await f.observe(child('message', 1250));
      await f.observe(child('completed', 1500));
      const records = await f.store.getByThread('home');
      const visible = records.filter(
        (m) => !m.extra?.semanticEvent || resolveProviderSemanticMessage(m.extra.semanticEvent).action !== 'suppress',
      );
      assert.equal(visible.length, 3, 'the existing history consumer must expose the accepted usage ledger');
      assert.ok(
        visible.every((m) => m.metadata?.subexecutionEvents?.length === 1),
        'retain the canonical F306 child identity',
      );
      assert.match(visible[2].content, /结果引用：thread:home#/);
    } finally {
      await f.call.stop();
    }
  });
});

describe('subexecution-continuity', () => {
  test('Live keeps admitted child provenance across a new root turn and records a resumed child turn', async () => {
    const options = {
      binding: { threadId: 'root', turnId: 'owner-1' },
      readThread: async () => null,
      emitChildTurnStarts: true,
      now: () => 1000,
    };
    let tracker = createCodexSubexecutionTracker(options);
    const start = await tracker.observe({
      method: 'item/started',
      params: {
        threadId: 'root',
        turnId: 'owner-1',
        item: {
          type: 'subAgentActivity',
          id: 'activity',
          kind: 'started',
          agentThreadId: 'child',
          agentPath: '/root/reader',
        },
      },
    });
    assert.equal(start.event?.root_turn_id, 'owner-1');
    await tracker.observe({ method: 'turn/started', params: { threadId: 'child', turn: { id: 'child-1' } } });
    const liveTracker = tracker as typeof tracker & { advanceRootTurn?(turnId: string): void };
    if (liveTracker.advanceRootTurn) liveTracker.advanceRootTurn('owner-2');
    else tracker = createCodexSubexecutionTracker({ ...options, binding: { threadId: 'root', turnId: 'owner-2' } });
    const late = await tracker.observe({
      method: 'item/completed',
      params: {
        threadId: 'child',
        turnId: 'child-1',
        item: { type: 'agentMessage', id: 'result-1', phase: 'final_answer', text: 'old request result' },
      },
    });
    assert.equal(late.scope, 'child', 'new owner topic cannot erase the child of the original request');
    assert.equal(late.event?.root_turn_id, 'owner-1');
    await tracker.observe({
      method: 'turn/completed',
      params: { threadId: 'child', turn: { id: 'child-1', status: 'completed' } },
    });
    const resumed = await tracker.observe({
      method: 'turn/started',
      params: { threadId: 'child', turn: { id: 'child-2' } },
    });
    assert.equal(resumed.event?.stage, 'started');
    assert.equal(resumed.event?.turn_id, 'child-2');
    assert.equal(resumed.event?.root_turn_id, 'owner-1');
    const replay = await tracker.observe({
      method: 'turn/started',
      params: { threadId: 'child', turn: { id: 'child-2' } },
    });
    assert.equal(replay.event, undefined);
    const denied = await tracker.observe({
      method: 'item/completed',
      params: {
        threadId: 'child',
        turnId: 'child-2',
        item: {
          type: 'mcpToolCall',
          id: 'denied-tool',
          tool: 'cat_cafe_list_tasks',
          status: 'failed',
          error: { message: 'Native tool admission is unavailable for this exact turn' },
        },
      },
    });
    assert.match(denied.event?.content ?? '', /native_turn_admission_unavailable/);
    assert.equal(denied.event?.message_phase, 'unknown', 'a tool denial is not a child final');
    const foreign = await tracker.observe({
      method: 'turn/completed',
      params: { threadId: 'other', turn: { id: 'child-2', status: 'completed' } },
    });
    assert.equal(foreign.scope, 'foreign');
  });
});

describe('companion-work-owner', () => {
  test('normal Live source keeps two actual F309 byte versions on their original Task across a fresh reader', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'f317-live-work-owner-'));
    const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#f5b942' } })
      .png()
      .toBuffer();
    await writeFile(join(root, 'review-input.png'), png);
    const f = await createLiveReviewFixture(root);
    t.after(async () => {
      await f.dispatch.close();
      f.store.close();
      await rm(root, { recursive: true, force: true });
    });
    const first = await f.media.prepare({ ...f.prepare, principal: f.human });
    const options = {
      ownerUserId: 'operator',
      projectPath: root,
      tasks: f.tasks,
      messages: f.messages,
      threads: f.threads,
      artifactLineage: f.globalArtifactWorkLineage,
      assertCurrent: async () => {},
    };
    const scope = { userId: 'operator', catId: createCatId(f.cat.actor.actorId), threadId: f.thread.id };
    const [v1] = await read(options, scope);
    assert.ok(v1);
    assert.equal(v1.destination.artifact?.contentRef, first.contentRef);
    const secondBytes = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#2180d4' } })
      .png()
      .toBuffer();
    await writeFile(join(root, 'second.png'), secondBytes);
    const second = f.publish('second.png');
    await f.owner.settle({
      contentRef: first.contentRef,
      expectedOwnerRevision: 1,
      bytes: secondBytes,
      operationId: 'second-version',
      actor: f.cat.actor,
      sourcePublication: {
        artifactRef: '/uploads/second.png',
        sourceRef: `message:${f.thread.id}:${second.id}`,
        revision: String(second.timestamp),
      },
    });
    const count = (await f.messages.getByThread(f.thread.id)).length;
    const fresh = await read({ ...options }, { ...scope });
    const v2 = fresh.find((row) => row.destination.artifact?.ownerRevision === 2);
    assert.ok(v2);
    assert.equal(v1.revision, fresh.find((row) => row.id === v1.id)?.revision);
    for (const [version, candidate] of [
      [1, v1],
      [2, v2],
    ] as const) {
      const publication = await resolve_2(options, scope, candidate);
      assert.equal(publication?.artifact?.contentRef, first.contentRef);
      assert.equal(publication?.artifact?.ownerRevision, version);
    }
    const firstBytes = await f.media.read(first.contentRef, 1, f.human);
    const nextBytes = await f.media.read(first.contentRef, 2, f.human);
    assert.notEqual(firstBytes.blobDigest, nextBytes.blobDigest);
    assert.equal(f.tasks.listByThread(f.thread.id).length, 1);
    assert.equal((await f.messages.getByThread(f.thread.id)).length, count);
  });
});

describe('owner-voice-context', () => {
  test('a persisted owner correction reaches the active native context even without a realtime handoff', async () => {
    const store = new MessageStore();
    const writes: Array<{ text: string; refs: readonly string[]; kind: string }> = [];
    let wakes = 0;
    const catId = createCatId('codex61-sol');
    const call = await LiveCompanionCall.create({
      binding: { userId: 'owner', threadId: 'home', catId, callId: 'revision-call' },
      householdToolsEnabled: false,
      messageStore: store,
      mcpDistDir: resolve('../mcp-server/dist'),
      allowedDirectories: [resolve('../../docs')],
      verifyNativeBinding: async () => true,
      publish() {},
    });
    await call.configure({
      CAT_CAFE_API_URL: 'http://localhost:3012',
      CAT_CAFE_USER_ID: 'owner',
      CAT_CAFE_THREAD_ID: 'home',
      CAT_CAFE_CAT_ID: catId,
      CAT_CAFE_INVOCATION_ID: 'original',
      CAT_CAFE_CALLBACK_TOKEN: 'test-token',
    });
    await call.ready('native', {
      submitText: async () => 'unused',
      wakeBoundary: () => wakes++,
      submitContextAtBoundary: async (text, refs, kind, signal, authorize) => {
        assert.equal(signal.aborted, false);
        assert.equal(await authorize(), true);
        writes.push({ text, refs, kind });
        return 'active';
      },
      request: async (method) => {
        if (method === 'thread/realtime/start') {
          await call.observe({
            method: 'thread/realtime/started',
            params: { threadId: 'native', realtimeSessionId: 'rtc' },
          });
          await call.observe({ method: 'thread/realtime/sdp', params: { threadId: 'native', sdp: 'answer' } });
        }
        if (method === 'turn/interrupt')
          await call.observe({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'active' } } });
        return {};
      },
    });
    try {
      await call.start('offer');
      await call.observe({ method: 'turn/started', params: { threadId: 'native', turn: { id: 'active' } } });
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.observe(voiceEnvelope('foreign-rtc', 'user', 'foreign-revision', '改回Chrome。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(
        writes.length,
        1,
        'the native backend must receive the owner correction, not wait for another handoff',
      );
      assert.equal(writes[0].kind, 'owner_voice_context');
      assert.match(writes[0].text, /不用Chrome了，改用iPad外放/);
      const row = store.getByThread('home', 100, 'owner')[0];
      assert.deepEqual(writes[0].refs, [`home#${row.id}`]);
      assert.ok(wakes > 0);
      await call.observe(voiceEnvelope('rtc', 'user', 'ipad-revision', '不用Chrome了，改用iPad外放。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(writes.length, 1, 'native replay does not repeat the update');
      await call.observe(voiceEnvelope('foreign-rtc', 'user', 'foreign-revision', '改回Chrome。', 'native'));
      await call.onSafeBoundary('tool_complete');
      assert.equal(writes.length, 1, 'foreign sessions cannot update the current choice');
    } finally {
      await call.stop();
    }
  });
});
