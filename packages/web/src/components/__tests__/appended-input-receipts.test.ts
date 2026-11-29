import type { CatId } from '@cat-cafe/shared';
import { describe, expect, it } from 'vitest';
import { appendedInputReadDisplay, projectAppendedInputReceipts } from '@/components/message-dispatch-projection';
import { dispatchReadText, dispatchReceiptDisplay } from '@/lib/dispatch-receipt-display';
import type { ChatMessage } from '@/stores/chat-types';
import {
  lifecycleInputIdentityForStoredMessage,
  MessageStore,
  type StoredMessage,
  settleLifecycleResponseInputs,
} from '../../../../api/dist/domains/cats/services/stores/ports/MessageStore.js';

function requireStored(store: MessageStore, id: string): StoredMessage {
  const found = store.getById(id);
  if (!found) throw new Error(`Expected stored message: ${id}`);
  return found;
}

function storedToChatMessage(stored: StoredMessage): ChatMessage {
  const agent = stored.from?.kind === 'agent';
  return {
    id: stored.id,
    from: stored.from,
    type: agent ? 'assistant' : 'user',
    ...(stored.catId ? { catId: stored.catId } : {}),
    content: stored.content,
    timestamp: stored.timestamp,
    ...(stored.visibility ? { visibility: stored.visibility } : {}),
    ...(stored.whisperTo ? { whisperTo: [...stored.whisperTo] } : {}),
    ...(stored.lifecycle ? { lifecycle: stored.lifecycle } : {}),
  };
}

const initial: ChatMessage = {
  id: 'source-initial',
  from: { kind: 'user', userId: 'co-creator' },
  type: 'user',
  content: '@狸花猫 开始',
  timestamp: new Date('2026-09-01T14:14:00.000Z').getTime(),
};

const appended: ChatMessage = {
  id: 'source-appended',
  from: { kind: 'user', userId: 'co-creator' },
  type: 'user',
  content: '@狸花猫 测试下追加消息的',
  timestamp: new Date('2026-09-01T14:14:08.000Z').getTime(),
};

const response: ChatMessage = {
  id: 'response-1',
  from: { kind: 'agent', catId: 'cat-1' },
  type: 'assistant',
  catId: 'cat-1',
  content: '收到',
  timestamp: initial.timestamp,
  lifecycle: {
    kind: 'response',
    orderKey: '1:response-1',
    invocationId: 'invocation-1',
    targetId: 'cat-1',
    inputEntryIds: ['entry-initial', 'entry-appended'],
    inputMessageIds: [initial.id, appended.id],
    status: 'completed',
    startedAt: initial.timestamp,
    completedAt: appended.timestamp + 1_000,
  },
};

describe('projectAppendedInputReceipts', () => {
  it('shows a confirmed native write as waiting for read while its internal turn is unfinished', () => {
    const receipt = dispatchReceiptDisplay(
      {
        targetId: 'cat-1',
        statusMessageId: response.id,
        phase: 'dispatched',
        dispatchedAt: appended.timestamp,
        appendAcceptance: 'written',
        inputRead: { status: 'pending' },
      },
      true,
    );
    expect(receipt.state).toBe('pending');
    expect(dispatchReadText(receipt, true)).toBe('已收到，等读取确认');
  });

  it('does not call an uncertain provider handoff received in the response receipt', () => {
    const source: ChatMessage = {
      ...appended,
      lifecycle: {
        kind: 'input',
        orderKey: '2:source',
        dispatchRefs: [
          {
            targetId: 'cat-1',
            statusMessageId: response.id,
            phase: 'dispatched',
            dispatchedAt: appended.timestamp,
            inputRead: { status: 'pending' },
          },
        ],
        appendFailures: [
          {
            targetId: 'cat-1',
            responseMessageId: response.id,
            invocationId: 'invocation-1',
            reason: 'exception',
            acceptance: 'unknown',
            at: appended.timestamp + 1,
          },
        ],
      },
    };
    expect(dispatchReadText(appendedInputReadDisplay(source, response), true)).toBe('正在核对收到没…');
    if (source.lifecycle?.kind !== 'input' || !source.lifecycle.appendFailures?.[0]) {
      throw new Error('The original input must retain its exact handoff failure');
    }
    const checked: ChatMessage = {
      ...source,
      lifecycle: {
        ...source.lifecycle,
        appendFailures: [{ ...source.lifecycle.appendFailures[0], checkedAt: appended.timestamp + 2 }],
      },
    };
    expect(dispatchReadText(appendedInputReadDisplay(checked, response), true)).toBe('已送出，没确认收到');
  });
  it('projects only inputs added after the initial dispatch input', () => {
    expect(projectAppendedInputReceipts(response, [appended, initial])).toEqual([appended]);
  });

  it('fails closed when lifecycle sources are unavailable', () => {
    expect(projectAppendedInputReceipts(response, [initial])).toEqual([]);
  });

  it('does not project ordinary response inputs as appended receipts', () => {
    if (response.lifecycle?.kind !== 'response') throw new Error('response fixture lifecycle missing');
    expect(
      projectAppendedInputReceipts(
        {
          ...response,
          lifecycle: { ...response.lifecycle, inputEntryIds: ['entry-initial'], inputMessageIds: [initial.id] },
        },
        [initial],
      ),
    ).toEqual([]);
  });

  it('does not mislabel initially coalesced messages as runtime appends', () => {
    if (response.lifecycle?.kind !== 'response') throw new Error('response fixture lifecycle missing');
    expect(
      projectAppendedInputReceipts(
        {
          ...response,
          lifecycle: {
            ...response.lifecycle,
            inputEntryIds: ['entry-initial'],
            inputMessageIds: [initial.id, appended.id],
          },
        },
        [initial, appended],
      ),
    ).toEqual([]);
  });

  it('projects an earlier queued input manually steered into a later run via exact appendDelivery, without claiming historical non-appends', () => {
    if (response.lifecycle?.kind !== 'response') throw new Error('response fixture lifecycle missing');
    const earlierQueued: ChatMessage = {
      ...appended,
      id: 'source-queued-earlier',
      timestamp: initial.timestamp - 1_000,
      lifecycle: {
        kind: 'input',
        orderKey: '0:source-queued-earlier',
        dispatchRefs: [
          {
            targetId: 'cat-1',
            statusMessageId: response.id,
            phase: 'settled',
            dispatchedAt: initial.timestamp + 2_000,
            appendAcceptance: 'accepted',
            appendDelivery: { dispatchStarted: true },
            inputRead: { status: 'read', at: initial.timestamp + 2_100 },
          },
        ],
      },
    };
    const historicalNonAppend: ChatMessage = {
      ...appended,
      id: 'source-historical-no-append-evidence',
      timestamp: initial.timestamp - 500,
      lifecycle: {
        kind: 'input',
        orderKey: '0:historical',
        dispatchRefs: [
          {
            targetId: 'cat-1',
            statusMessageId: response.id,
            phase: 'settled',
            dispatchedAt: initial.timestamp,
          },
        ],
      },
    };
    const responseWithBoth: ChatMessage = {
      ...response,
      lifecycle: {
        ...response.lifecycle,
        inputEntryIds: ['entry-initial', 'entry-queued', 'entry-historical'],
        inputMessageIds: [initial.id, earlierQueued.id, historicalNonAppend.id],
      },
    };
    expect(projectAppendedInputReceipts(responseWithBoth, [initial, earlierQueued, historicalNonAppend])).toEqual([
      earlierQueued,
    ]);
  });

  it('projects the first and subsequent public appends on a private-started turn from real MessageStore without exposing private inputs or mislabeling initial multi-entry batches', async () => {
    const store = new MessageStore();
    const catOne = 'cat-1' as CatId;
    const secret = store.append({
      userId: 'owner',
      threadId: 'thread-priv',
      from: { kind: 'user', userId: 'owner' },
      content: '绝密私聊触发内容',
      mentions: [catOne],
      timestamp: 10,
      visibility: 'whisper',
      whisperTo: [catOne],
    });
    const startedResponse = store.append({
      userId: 'owner',
      threadId: 'thread-priv',
      from: { kind: 'agent', catId: catOne },
      content: '',
      mentions: [],
      timestamp: 20,
      lifecycle: {
        kind: 'response',
        orderKey: '20:turn-priv',
        invocationId: 'turn-priv',
        targetId: catOne,
        inputEntryIds: ['private-entry'],
        inputMessageIds: [],
        status: 'processing',
        startedAt: 20,
      },
    });
    const firstPublic = store.append({
      userId: 'owner',
      threadId: 'thread-priv',
      from: { kind: 'user', userId: 'owner' },
      content: '第一条公开插话',
      mentions: [catOne],
      timestamp: 25,
    });

    const firstAdmission = store.commitLifecycleAppendAdmission({
      threadId: 'thread-priv',
      entryId: 'public-append-entry-1',
      inputMessageIds: [firstPublic.id],
      runs: [
        {
          targetId: 'cat-1',
          invocationId: 'turn-priv',
          responseMessageId: startedResponse.id,
          dispatchedAt: 26,
          awaitingAcceptance: true,
          requiresCompletion: true,
          inputReadSupported: true,
        },
      ],
    });
    expect(firstAdmission.kind).toBe('applied');
    const admittedFirst = requireStored(store, firstPublic.id);
    const identityFirst = lifecycleInputIdentityForStoredMessage(admittedFirst);
    expect(
      store.advanceLifecycleInputDispatch(firstPublic.id, {
        ...identityFirst,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 26,
        appendDelivery: { dispatchStarted: true, requiresCompletion: true },
      }).kind,
    ).toBe('applied');
    expect(
      store.advanceLifecycleInputDispatch(firstPublic.id, {
        ...identityFirst,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 26,
        inputRead: { status: 'read', at: 27 },
      }).kind,
    ).toBe('applied');

    const processingResponseChat = storedToChatMessage(requireStored(store, startedResponse.id));
    const firstPublicChatRunning = storedToChatMessage(requireStored(store, firstPublic.id));
    expect(
      processingResponseChat.lifecycle?.kind === 'response' ? processingResponseChat.lifecycle.inputEntryIds : [],
    ).toEqual(['private-entry', 'public-append-entry-1']);
    expect(
      processingResponseChat.lifecycle?.kind === 'response' ? processingResponseChat.lifecycle.inputMessageIds : [],
    ).toEqual([firstPublic.id]);

    // Public timeline does not even include the private trigger; index 0 public append must still project.
    expect(
      projectAppendedInputReceipts(processingResponseChat, [processingResponseChat, firstPublicChatRunning]),
    ).toEqual([firstPublicChatRunning]);
    expect(appendedInputReadDisplay(firstPublicChatRunning, processingResponseChat)).toMatchObject({
      state: 'read',
      turn: 'running',
    });

    // Accept the first public append, then steer an earlier-queued second public append into the same turn.
    expect(
      store.advanceLifecycleInputDispatch(firstPublic.id, {
        ...identityFirst,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 26,
        appendAcceptance: 'accepted',
      }).kind,
    ).toBe('applied');
    const secondPublic = store.append({
      userId: 'owner',
      threadId: 'thread-priv',
      from: { kind: 'user', userId: 'owner' },
      content: '更早排队后引导的第二条公开插话',
      mentions: [catOne],
      timestamp: 15,
    });
    expect(
      store.commitLifecycleAppendAdmission({
        threadId: 'thread-priv',
        entryId: 'public-append-entry-2',
        inputMessageIds: [secondPublic.id],
        runs: [
          {
            targetId: 'cat-1',
            invocationId: 'turn-priv',
            responseMessageId: startedResponse.id,
            dispatchedAt: 30,
            awaitingAcceptance: true,
            requiresCompletion: true,
            inputReadSupported: true,
          },
        ],
      }).kind,
    ).toBe('applied');
    const identitySecond = lifecycleInputIdentityForStoredMessage(requireStored(store, secondPublic.id));
    expect(
      store.advanceLifecycleInputDispatch(secondPublic.id, {
        ...identitySecond,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 30,
        appendDelivery: { dispatchStarted: true, requiresCompletion: true },
      }).kind,
    ).toBe('applied');
    expect(
      store.advanceLifecycleInputDispatch(secondPublic.id, {
        ...identitySecond,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 30,
        inputRead: { status: 'read', at: 31 },
      }).kind,
    ).toBe('applied');
    expect(
      store.advanceLifecycleInputDispatch(secondPublic.id, {
        ...identitySecond,
        targetId: 'cat-1',
        statusMessageId: startedResponse.id,
        phase: 'dispatched',
        dispatchedAt: 30,
        appendAcceptance: 'accepted',
      }).kind,
    ).toBe('applied');

    const terminal = store.commitLifecycleResponseTerminal(startedResponse.id, {
      invocationId: 'turn-priv',
      status: 'completed',
      completedAt: 40,
      content: '已完成任务',
      mentions: [],
      origin: 'stream',
    });
    expect(terminal.kind).toBe('applied');
    if (terminal.kind !== 'applied') throw new Error('terminal commit failed');
    await settleLifecycleResponseInputs(store, terminal.message, startedResponse.id, [
      secret.id,
      firstPublic.id,
      secondPublic.id,
    ]);

    const settledResponseChat = storedToChatMessage(requireStored(store, startedResponse.id));
    const firstSettledChat = storedToChatMessage(requireStored(store, firstPublic.id));
    const secondSettledChat = storedToChatMessage(requireStored(store, secondPublic.id));
    const secretSettledChat = storedToChatMessage(requireStored(store, secret.id));
    const projectedBoth = projectAppendedInputReceipts(settledResponseChat, [
      secretSettledChat,
      settledResponseChat,
      firstSettledChat,
      secondSettledChat,
    ]);
    expect(projectedBoth).toEqual([firstSettledChat, secondSettledChat]);
    expect(projectedBoth.some((item) => item.id === secret.id)).toBe(false);
    expect(appendedInputReadDisplay(firstSettledChat, settledResponseChat)).toMatchObject({
      state: 'read',
      turn: 'ended',
    });
    expect(appendedInputReadDisplay(secondSettledChat, settledResponseChat)).toMatchObject({
      state: 'read',
      turn: 'ended',
    });

    // Negative check: multi-entry initial batch without explicit append evidence is never mislabeled as appended.
    const secondInitial: ChatMessage = {
      ...initial,
      id: 'source-initial-2',
      timestamp: initial.timestamp,
      lifecycle: {
        kind: 'input',
        orderKey: '0:source-initial-2',
        dispatchRefs: [
          {
            targetId: 'cat-1',
            statusMessageId: 'response-initial-batch',
            phase: 'settled',
            dispatchedAt: initial.timestamp,
            inputRead: { status: 'read', at: initial.timestamp + 100 },
          },
        ],
      },
    };
    const initialBatchResponse: ChatMessage = {
      ...response,
      id: 'response-initial-batch',
      lifecycle: {
        kind: 'response',
        orderKey: '1:response-initial-batch',
        invocationId: 'inv-batch',
        targetId: 'cat-1',
        inputEntryIds: ['entry-initial-1', 'entry-initial-2'],
        inputMessageIds: [initial.id, secondInitial.id],
        status: 'completed',
        startedAt: initial.timestamp,
        completedAt: initial.timestamp + 5_000,
      },
    };
    expect(projectAppendedInputReceipts(initialBatchResponse, [initial, secondInitial])).toEqual([]);
  });
});

describe('appended delivery copy names the four turn states and per-supplement receipts', () => {
  const readAt = appended.timestamp + 2_000;
  const ref = (extra: { appendAcceptance?: 'written' | 'accepted'; requiresCompletion?: boolean }) => ({
    targetId: 'cat-1',
    statusMessageId: response.id,
    phase: 'dispatched' as const,
    dispatchedAt: appended.timestamp,
    inputRead: { status: 'read' as const, at: readAt },
    appendDelivery: {
      dispatchStarted: true,
      ...(extra.requiresCompletion === false ? {} : { requiresCompletion: true }),
    },
    ...(extra.appendAcceptance ? { appendAcceptance: extra.appendAcceptance } : {}),
  });

  it('says delivered and still running while the turn has not completed', () => {
    const receipt = dispatchReceiptDisplay(ref({ appendAcceptance: 'written' }), true, undefined, 'processing');
    expect(dispatchReadText(receipt, true)).toMatch(/^已送达 \d{2}:\d{2} · 本轮进行中$/);
    const singlePhase = dispatchReceiptDisplay(
      ref({ appendAcceptance: 'accepted', requiresCompletion: false }),
      true,
      undefined,
      'processing',
    );
    expect(dispatchReadText(singlePhase, true)).toMatch(/^已送达 \d{2}:\d{2} · 本轮进行中$/);
  });

  it('says the turn ended once the supplement has its completion proof', () => {
    const twoPhase = dispatchReceiptDisplay(ref({ appendAcceptance: 'accepted' }), false, undefined, 'completed');
    expect(dispatchReadText(twoPhase, true)).toMatch(/^已送达 \d{2}:\d{2} · 本轮已结束$/);
    const singlePhase = dispatchReceiptDisplay(
      ref({ appendAcceptance: 'accepted', requiresCompletion: false }),
      false,
      undefined,
      'completed',
    );
    expect(dispatchReadText(singlePhase, true)).toMatch(/^已送达 \d{2}:\d{2} · 本轮已结束$/);
  });

  it('never presents an interrupted or stopped turn as ended across provider kinds', () => {
    const incompleteFailure = dispatchReceiptDisplay(ref({ appendAcceptance: 'written' }), false, {
      orderKey: '2:source-appended',
      appendFailures: [
        {
          targetId: 'cat-1',
          invocationId: 'invocation-1',
          responseMessageId: response.id,
          reason: 'exception',
          acceptance: 'incomplete',
          at: readAt + 1_000,
        },
      ],
    });
    expect(dispatchReadText(incompleteFailure, true)).toMatch(/^已送达 \d{2}:\d{2} · 未完成$/);

    for (const status of ['canceled', 'failed', 'interrupted'] as const) {
      const singlePhaseStopped = dispatchReceiptDisplay(
        ref({ appendAcceptance: 'accepted', requiresCompletion: false }),
        false,
        undefined,
        status,
      );
      expect(dispatchReadText(singlePhaseStopped, true)).toMatch(/^已送达 \d{2}:\d{2} · 未完成$/);

      const twoPhaseUnfinished = dispatchReceiptDisplay(ref({ appendAcceptance: 'written' }), false, undefined, status);
      expect(dispatchReadText(twoPhaseUnfinished, true)).toMatch(/^已送达 \d{2}:\d{2} · 未完成$/);
    }
  });

  it('preserves an earlier supplement own completion even if a later sub-turn is running or stopped', () => {
    const settledSubTurn = dispatchReceiptDisplay(ref({ appendAcceptance: 'accepted' }), false, undefined, 'canceled');
    expect(dispatchReadText(settledSubTurn, true)).toMatch(/^已送达 \d{2}:\d{2} · 本轮已结束$/);

    const pendingReadAfterOwnTurn = dispatchReceiptDisplay(
      {
        ...ref({ appendAcceptance: 'accepted' }),
        inputRead: { status: 'pending' },
      },
      true,
      undefined,
      'processing',
    );
    expect(pendingReadAfterOwnTurn).toMatchObject({ state: 'unconfirmed', pulse: false });
    expect(dispatchReadText(pendingReadAfterOwnTurn, true)).toBe('已收到，没确认读到');
  });

  it('marks completion unconfirmed when the turn ended without a completion proof', () => {
    const missingTwoPhaseReceipt = dispatchReceiptDisplay(
      ref({ appendAcceptance: 'written' }),
      false,
      undefined,
      'completed',
    );
    expect(dispatchReadText(missingTwoPhaseReceipt, true)).toMatch(/^已送达 \d{2}:\d{2} · 完成待确认$/);

    const unloadedSinglePhase = dispatchReceiptDisplay(
      ref({ appendAcceptance: 'accepted', requiresCompletion: false }),
      false,
    );
    expect(dispatchReadText(unloadedSinglePhase, true)).toMatch(/^已送达 \d{2}:\d{2} · 完成待确认$/);
  });
});
