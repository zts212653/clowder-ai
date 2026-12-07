import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { InvocationQueue } from '../../../../src/domains/cats/services/agents/invocation/InvocationQueue.js';
import {
  MessageStore,
  type ThreadMessageReadOptions,
} from '../../../../src/domains/cats/services/stores/ports/MessageStore.js';
import {
  type LivePageActionPort,
  pageActionGrantSha256,
  runLivePageAction,
} from '../../../../src/domains/concierge/action/LivePageAction.js';
import { type PageActionResult } from '../../../../src/domains/concierge/action/PageActionLoop.js';
import { LivePageActionApprovalLedger } from '../../../../src/domains/concierge/live/host/page-action/live-page-action-approval-ledger.js';
import { LivePageActionAuthority } from '../../../../src/domains/concierge/live/host/page-action/live-page-action-authority.js';
import {
  appendUser,
  fixture,
  issueFixtureApproval,
  scope,
  startedActionCall,
} from '../../../helpers/f317-page-action-fixture.js';

describe('page-action-approval-ledger', () => {
  test('one per-call owner record verifies exact source, scope, action and expiry, then revokes', async () => {
    const f = fixture();
    const ledger = new LivePageActionApprovalLedger();
    const record = await issueFixtureApproval(ledger, f);
    const probe = { ...record, signal: new AbortController().signal };
    assert.equal(await ledger.verify(probe), true);
    assert.equal(await ledger.verify({ ...probe, requestRevision: 'b'.repeat(64) }), false);
    assert.equal(await ledger.verify({ ...probe, actionSha256: 'c'.repeat(64) }), false);
    assert.equal(await ledger.verify({ ...probe, scope: { ...record.scope, generation: 2 } }), false);
    assert.equal(await ledger.verify({ ...probe, expiresAtMs: record.expiresAtMs - 1 }), false);
    ledger.revoke(record.approvalId);
    assert.equal(await ledger.verify(probe), false);
    assert.throws(() => ledger.issue(record), /unavailable/, 'a revoked ID cannot be reissued');
  });

  test('a retired call closes its approval ledger and refuses further checks', async () => {
    const f = fixture();
    const ledger = new LivePageActionApprovalLedger();
    const record = await issueFixtureApproval(ledger, f);
    ledger.close();
    assert.equal(await ledger.verify({ ...record, signal: new AbortController().signal }), false);
    assert.throws(() => ledger.issue(record), /unavailable/);
  });
});

describe('page-action-lifecycle', () => {
  function setup() {
    const controller = new AbortController();
    const scope = {
      userId: 'owner',
      threadId: 'home',
      catId: createCatId('codex6-sol'),
      invocationId: 'invocation-1',
      callId: 'call-1',
      generation: 1,
    };
    const request = { sourceRef: 'home#owner-message-1', revision: 'r1', text: 'Fill the note' };
    const candidate = { id: 'note', operation: 'fill' as const, label: 'Note', fingerprint: 'input|note|1' };
    const grant = {
      authorityId: 'grant-1',
      permissionScope: 'fixture-note',
      expiresAtMs: Date.now() + 60_000,
      action: {
        origin: 'http://127.0.0.1:5227',
        url: 'http://127.0.0.1:5227/',
        requestRevision: 'r1',
        actions: [
          {
            targetId: 'note',
            operation: 'fill' as const,
            value: 'filled',
            fingerprint: candidate.fingerprint,
            expectedReadback: 'filled',
          },
        ],
      },
    };
    let readback = 'empty',
      effects = 0,
      closeCalls = 0;
    let onClose: () => Promise<void> = async () => {};
    const admission = {
      scope,
      request,
      grant,
      signal: controller.signal,
      async readCurrent() {
        return {
          scope,
          request: {
            sourceRef: request.sourceRef,
            revision: request.revision,
            textSha256: createHash('sha256').update(request.text).digest('hex'),
            kind: 'direct_owner' as const,
          },
          grant: {
            authorityId: grant.authorityId,
            permissionScope: grant.permissionScope,
            expiresAtMs: grant.expiresAtMs,
            actionSha256: pageActionGrantSha256(grant.action),
          },
        };
      },
    };
    const selector = {
      async select(input: { signal: AbortSignal }) {
        assert.equal(input.signal, controller.signal);
        return { kind: 'act' as const, targetId: 'note', operation: 'fill' as const, value: 'filled' };
      },
    };
    const port: LivePageActionPort = {
      async inspect() {
        return { origin: grant.action.origin, url: grant.action.url, readback, candidates: [candidate] };
      },
      async perform(_choice, _fingerprint, _url, _revision, fence) {
        const state = await fence();
        if (state !== 'current') return state;
        effects++;
        readback = 'filled';
        return 'applied';
      },
      async close() {
        closeCalls++;
        await onClose();
      },
    };
    return {
      admission,
      selector,
      port,
      controller,
      effects: () => effects,
      closeCalls: () => closeCalls,
      onClose: (callback: () => Promise<void>) => {
        onClose = callback;
      },
    };
  }

  async function settleSoon(pending: Promise<PageActionResult>) {
    return Promise.race([
      pending,
      new Promise<{ status: 'timeout_after_abort' }>((resolve) =>
        setTimeout(() => resolve({ status: 'timeout_after_abort' }), 450),
      ),
    ]);
  }

  test('stop settles a hanging initial inspection and closes the actor', async () => {
    const x = setup();
    x.port.inspect = async () => new Promise<never>(() => {});
    const pending = runLivePageAction(x);
    setTimeout(() => x.controller.abort('stopped'), 10);
    assert.equal((await settleSoon(pending)).status, 'cancelled');
    assert.equal(x.closeCalls(), 1);
    assert.equal(x.effects(), 0);
  });

  test('stop settles a hanging selector before effect', async () => {
    const x = setup();
    x.selector.select = async () => new Promise<never>(() => {});
    const pending = runLivePageAction(x);
    setTimeout(() => x.controller.abort('stopped'), 10);
    assert.equal((await settleSoon(pending)).status, 'cancelled');
    assert.equal(x.closeCalls(), 1);
  });

  test('stop during a hanging perform is unknown and closes the actor', async () => {
    const x = setup();
    x.port.perform = async () => new Promise<never>(() => {});
    const pending = runLivePageAction(x);
    setTimeout(() => x.controller.abort('stopped'), 10);
    assert.equal((await settleSoon(pending)).status, 'unknown');
    assert.equal(x.closeCalls(), 1);
  });

  test('stop during a hanging post-effect readback is unknown', async () => {
    const x = setup();
    const inspect = x.port.inspect;
    x.port.inspect = async () => {
      if (x.effects() === 1) {
        setTimeout(() => x.controller.abort('stopped'), 10);
        return new Promise<never>(() => {});
      }
      return inspect();
    };
    assert.equal((await settleSoon(runLivePageAction(x))).status, 'unknown');
    assert.equal(x.effects(), 1);
    assert.equal(x.closeCalls(), 1);
  });

  test('a hung actor close yields a bounded unknown result', async () => {
    const x = setup();
    x.onClose(async () => new Promise<never>(() => {}));
    x.controller.abort('stopped');
    assert.equal((await settleSoon(runLivePageAction(x))).status, 'unknown');
    assert.equal(x.closeCalls(), 1);
  });
});

describe('page-action-order', () => {
  function timestampOrderedMessages(store: MessageStore) {
    return {
      getById: (id: string) => store.getById(id),
      getByThread: (threadId: string, limit?: number, userId?: string, options?: ThreadMessageReadOptions) =>
        [...store.getByThread(threadId, limit, userId, options)].sort(
          (left, right) => left.timestamp - right.timestamp || left.id.localeCompare(right.id),
        ),
      getByThreadAfter: (threadId: string, afterId?: string, limit?: number, userId?: string) =>
        store.getByThreadAfter(threadId, afterId, limit, userId),
    };
  }

  test('a later persisted owner correction supersedes a source despite an older timeline timestamp', async () => {
    const f = fixture();
    const correction = appendUser(
      f.store,
      'Wait, use another note',
      'owner-request-backdated',
      f.source.timestamp - 1_000,
    );
    const messages = timestampOrderedMessages(f.store);
    assert.equal(messages.getByThread(scope.threadId, 256, scope.userId).at(-1)?.id, f.source.id);
    assert.equal(messages.getByThreadAfter(scope.threadId, f.source.id).at(-1)?.id, correction.id);
    const ledger = new LivePageActionApprovalLedger();
    await issueFixtureApproval(ledger, f);
    const authority = new LivePageActionAuthority({
      currentScope: () => scope,
      messages,
      isCurrentThread: async () => true,
      verifyCompanion: async () => true,
      verifyApproval: (input) => ledger.verify(input),
      run: (operation) => operation(),
    });
    await assert.rejects(
      authority.stage({ requestMessageId: f.source.id, approval: f.approval, port: f.port }),
      /Direct owner request unavailable/,
    );
    assert.equal(f.effects(), 0);
    assert.equal(f.closed(), true);
  });

  test('a later queued owner correction with a backdated timeline score never permits the old action', async () => {
    const f = fixture();
    const queue = new InvocationQueue();
    const content = 'Wait, do something else';
    const from = { kind: 'user' as const, userId: scope.userId };
    const admitted = await queue.send(
      f.store,
      {
        userId: scope.userId,
        threadId: scope.threadId,
        from,
        content,
        mentions: [scope.catId],
        timestamp: f.source.timestamp - 1_000,
        deliveryStatus: 'queued',
      },
      {
        kind: 'conversation_input',
        userId: scope.userId,
        threadId: scope.threadId,
        from,
        ownerAuthProvenance: 'strict',
        content,
        targetCats: [scope.catId],
        intent: 'coordinate',
      },
    );
    assert.ok(admitted.message);
    const correction = admitted.message;
    const messages = timestampOrderedMessages(f.store);
    assert.equal(
      messages.getByThread(scope.threadId, 256, scope.userId, { includeQueuedUserMessages: true }).at(-1)?.id,
      f.source.id,
    );
    assert.deepEqual(messages.getByThreadAfter(scope.threadId, f.source.id), []);
    assert.equal(correction.deliveryStatus, 'queued');
    const ledger = new LivePageActionApprovalLedger();
    await issueFixtureApproval(ledger, f);
    const authority = new LivePageActionAuthority({
      currentScope: () => scope,
      messages,
      isCurrentThread: async () => true,
      verifyCompanion: async () => true,
      verifyApproval: (input) => ledger.verify(input),
      run: (operation) => operation(),
    });
    await assert.rejects(
      authority.stage({ requestMessageId: f.source.id, approval: f.approval, port: f.port }),
      /Direct owner request unavailable/,
    );
    assert.equal(f.closed(), true);
    assert.equal(f.effects(), 0);
  });

  test('a backdated recalled owner turn cannot leave an older direct action current', async () => {
    const f = fixture();
    const recalled = {
      ...f.source,
      id: 'recalled-owner-correction',
      content: '',
      timestamp: f.source.timestamp - 1_000,
      deliveryStatus: 'canceled' as const,
      _tombstone: true as const,
      recall: { version: 1 as const, exposure: 'seen' as const, recalledAt: Date.now() },
    };
    const base = timestampOrderedMessages(f.store);
    const messages = {
      ...base,
      getByThread: (threadId: string, limit?: number, userId?: string, options?: ThreadMessageReadOptions) =>
        [...base.getByThread(threadId, limit, userId, options), recalled].sort(
          (left, right) => left.timestamp - right.timestamp || left.id.localeCompare(right.id),
        ),
    };
    assert.equal(messages.getByThread(scope.threadId, 256, scope.userId).at(-1)?.id, f.source.id);
    const ledger = new LivePageActionApprovalLedger();
    await issueFixtureApproval(ledger, f);
    const authority = new LivePageActionAuthority({
      currentScope: () => scope,
      messages,
      isCurrentThread: async () => true,
      verifyCompanion: async () => true,
      verifyApproval: (input) => ledger.verify(input),
      run: (operation) => operation(),
    });
    await assert.rejects(
      authority.stage({ requestMessageId: f.source.id, approval: f.approval, port: f.port }),
      /Direct owner request unavailable/,
    );
    assert.equal(f.closed(), true);
    assert.equal(f.effects(), 0);
  });

  test('a saturated after-source scan refuses to infer that no later owner correction exists', async () => {
    const f = fixture();
    for (let i = 0; i < 256; i++)
      f.store.append({
        userId: scope.userId,
        threadId: scope.threadId,
        from: { kind: 'agent', catId: scope.catId },
        content: `unrelated assistant message ${i}`,
        mentions: [],
        timestamp: Date.now(),
      });
    await assert.rejects(
      f.authority.stage({ requestMessageId: f.source.id, approval: f.approval, port: f.port }),
      /Direct owner request unavailable/,
    );
    assert.equal(f.closed(), true);
    assert.equal(f.effects(), 0);
  });
});

describe('page-action-voice', () => {
  const phrase = '把今日便签改成待伞';
  const committed = (id: string, role = 'user', session = 'rtc', native = 'native') => ({
    method: 'thread/realtime/item/completed',
    params: {
      threadId: native,
      item: { id, realtimeSessionId: session, type: 'transcriptSegment', role, text: phrase },
    },
  });

  test('committed same-call ASR is a current request, but only a fresh owner approval permits an effect', async () => {
    const f = fixture();
    const { call, approvalLedger } = await startedActionCall(f);
    try {
      await call.observe({
        method: 'thread/realtime/transcript/delta',
        params: { threadId: 'native', role: 'user', delta: phrase },
      });
      assert.equal(await call.boundaryContexts.inspectPageActionRequest(f.source.id), null);
      await call.observe(committed('spoken-request'));
      await call.observe({
        method: 'thread/realtime/transcript/done',
        params: { threadId: 'native', role: 'user', text: phrase },
      });
      const source = f.store.getByThread('home', 20, 'owner').find((m) => m.content === phrase);
      assert.ok(source);
      const preview = await call.boundaryContexts.inspectPageActionRequest(source.id);
      assert.equal(preview?.request.text, phrase, 'the actual ASR homophone must remain unchanged');
      assert.equal(preview.request.sourceRef, `home#${source.id}`);
      assert.equal(f.effects(), 0, 'a spoken request is not action approval');
      await assert.rejects(
        call.boundaryContexts.runPageAction({
          requestMessageId: source.id,
          approval: f.approval,
          port: f.port,
          selector: f.selector,
        }),
        /approval unavailable/,
      );
      const approval = { ...f.approval, approvalId: 'owner-confirmed-spoken-request' };
      await issueFixtureApproval(approvalLedger, f, source, approval);
      const result = await call.boundaryContexts.runPageAction({
        requestMessageId: source.id,
        approval,
        port: f.port,
        selector: f.selector,
      });
      assert.equal(result.status, 'applied');
      assert.equal(f.effects(), 1);
    } finally {
      await call.stop();
    }
  });

  test('foreign sessions, assistant text, and renderer-copied voice metadata do not admit an owner request', async () => {
    for (const [role, session, native] of [
      ['user', 'foreign', 'native'],
      ['user', 'rtc', 'foreign'],
      ['assistant', 'rtc', 'native'],
    ]) {
      const f = fixture();
      const { call } = await startedActionCall(f);
      try {
        await call.observe(committed('not-owner-input', role, session, native));
        const source = f.store.getByThread('home', 20, 'owner').find((m) => m.content === phrase);
        if (source) assert.equal(await call.boundaryContexts.inspectPageActionRequest(source.id), null);
        const forged = f.store.append({
          userId: 'owner',
          threadId: 'home',
          from: { kind: 'user', userId: 'owner' },
          content: phrase,
          mentions: [],
          timestamp: Date.now(),
          extra: {
            liveCompanion: {
              callId: call.id,
              modality: 'voice',
              role: 'user',
              nativeThreadId: 'native',
              realtimeSessionId: 'rtc',
              nativeItemId: 'copied',
            },
          },
        });
        assert.equal(await call.boundaryContexts.inspectPageActionRequest(forged.id), null);
        assert.equal(f.effects(), 0);
      } finally {
        await call.stop();
      }
    }
  });

  test('replayed committed ASR and a new speech interruption cannot revive the old source', async () => {
    const f = fixture();
    const { call } = await startedActionCall(f);
    try {
      await call.observe(committed('once'));
      await call.observe({
        method: 'thread/realtime/transcript/done',
        params: { threadId: 'native', role: 'user', text: phrase },
      });
      const source = f.store.getByThread('home', 20, 'owner').find((m) => m.content === phrase);
      assert.ok(source);
      assert.ok(await call.boundaryContexts.inspectPageActionRequest(source.id));
      await call.observe(committed('once'));
      await call.observe({
        method: 'thread/realtime/transcript/done',
        params: { threadId: 'native', role: 'user', text: phrase },
      });
      assert.equal(await call.boundaryContexts.inspectPageActionRequest(source.id), null);
      await call.observe({
        method: 'thread/realtime/transcript/delta',
        params: { threadId: 'native', role: 'user', delta: '取消' },
      });
      assert.equal(await call.boundaryContexts.inspectPageActionRequest(source.id), null);
      assert.equal(f.effects(), 0);
    } finally {
      await call.stop();
    }
  });

  test('a durable ASR commit finishing after the next speech began cannot acquire its newer epoch', async (t) => {
    const f = fixture();
    const { call } = await startedActionCall(f);
    const append = f.store.appendIdempotent.bind(f.store);
    let release: () => void = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.mock.method(f.store, 'appendIdempotent', async (input) => {
      await wait;
      return append(input);
    });
    try {
      const committing = call.observe(committed('delayed'));
      await call.observe({
        method: 'thread/realtime/transcript/done',
        params: { threadId: 'native', role: 'user', text: phrase },
      });
      await call.observe({
        method: 'thread/realtime/transcript/delta',
        params: { threadId: 'native', role: 'user', delta: '取消' },
      });
      release();
      await committing;
      await call.observe({
        method: 'thread/realtime/transcript/done',
        params: { threadId: 'native', role: 'user', text: '取消' },
      });
      const source = f.store.getByThread('home', 20, 'owner').find((m) => m.content === phrase);
      assert.ok(source);
      assert.equal(await call.boundaryContexts.inspectPageActionRequest(source.id), null);
      assert.equal(f.effects(), 0);
    } finally {
      release();
      await call.stop();
    }
  });
});
