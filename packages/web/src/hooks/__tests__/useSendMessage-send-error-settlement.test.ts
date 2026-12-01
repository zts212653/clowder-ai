// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Row {
  id: string;
  type: string;
  variant?: string;
  content: string;
  timestamp: number;
}

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock('@/utils/api-client', () => ({ apiFetch }));
vi.mock('@/hooks/useChatCommands', () => ({ useChatCommands: () => ({ processCommand: async () => false }) }));

vi.mock('@/stores/chatStore', () => {
  const rows: Record<string, Row[]> = {};
  const state = {
    currentThreadId: 'thread-1',
    addMessageToThread: vi.fn((threadId: string, msg: Row) => {
      const list = (rows[threadId] ??= []);
      if (list.some((row) => row.id === msg.id)) return;
      list.push(msg);
    }),
    getThreadState: (threadId: string) => ({ messages: rows[threadId] ?? [] }),
    patchThreadMessage: vi.fn((threadId: string, id: string, patch: Partial<Row>) => {
      const list = rows[threadId] ?? [];
      const index = list.findIndex((row) => row.id === id);
      if (index >= 0) list[index] = { ...list[index]!, ...patch };
    }),
    removeThreadMessage: vi.fn((threadId: string, id: string) => {
      const list = rows[threadId];
      if (!list) return;
      rows[threadId] = list.filter((row) => row.id !== id);
    }),
    clearThreadMessageDeletion: vi.fn(),
    /** Test-only probe: what the owner would see in this conversation's history. */
    __rows: (threadId: string) => rows[threadId] ?? [],
    __reset: () => {
      for (const key of Object.keys(rows)) delete rows[key];
    },
  };
  return {
    useChatStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
  };
});

import { settleAdmittedSendNotices, settleOwnedSendNotices } from '@/hooks/send-error-notice';
import { useSendMessage } from '@/hooks/useSendMessage';
import { sendHeldDraft } from '@/pdl/PdlAppHost';
import { useChatStore } from '@/stores/chatStore';
import { observeApiSessionOwner } from '@/utils/api-session-identity';

type ProbeStore = { __rows: (threadId: string) => Row[]; __reset: () => void };
const store = useChatStore.getState() as unknown as ProbeStore;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

let send: ReturnType<typeof useSendMessage>['handleSend'];
function Probe() {
  send = useSendMessage('thread-1').handleSend;
  return null;
}
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(async () => {
  apiFetch.mockReset();
  store.__reset();
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(React.createElement(Probe)));
});
afterEach(() => {
  if (root) act(() => root.unmount());
  host?.remove();
});

const timeout = () => Object.assign(new Error('网络请求超时，请重试。'), { name: 'TimeoutError' });
const queued = { ok: true, status: 202, json: async () => ({ status: 'queued', entryId: 'queue:1' }) };

function errorRows(): Row[] {
  return store.__rows('thread-1').filter((row) => row.variant === 'error');
}

it('keeps a confirmed PDL retry quiet after the reader loads six older History pages', async () => {
  const owner = 'paging-owner';
  const from = { kind: 'user' as const, userId: owner };
  observeApiSessionOwner(owner);
  const keys: string[] = [];
  const sendDraft = () =>
    sendHeldDraft({
      owner,
      threadId: 'thread-1',
      signature: 'unchanged held draft',
      keyed: true,
      send: (key) => {
        keys.push(key);
        return send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: key,
        });
      },
      hold: () => {},
      clear: () => {},
    });
  try {
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => expect(await sendDraft()).toBe(false));
    expect(errorRows()).toHaveLength(1);
    settleOwnedSendNotices('thread-1', [{ clientMessageId: keys[0], from }]);
    expect(errorRows()).toHaveLength(0);
    for (let page = 0; page < 6; page += 1) {
      settleOwnedSendNotices(
        'thread-1',
        Array.from({ length: 50 }, (_, index) => ({ clientMessageId: `older-history-${page}-${index}`, from })),
      );
    }
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => expect(await sendDraft()).toBe(false));
    expect(keys[1]).toBe(keys[0]);
    expect(errorRows()).toHaveLength(0);
  } finally {
    observeApiSessionOwner(null);
    sessionStorage.clear();
  }
});

it('keeps admission with its owner when another account signs in and the owner returns', async () => {
  const idempotencyKey = 'session-specific-attempt';
  observeApiSessionOwner('previous-owner');
  settleOwnedSendNotices('thread-1', [
    { clientMessageId: idempotencyKey, from: { kind: 'user', userId: 'previous-owner' } },
  ]);
  observeApiSessionOwner('next-owner');
  try {
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () =>
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, { idempotencyKey }),
      ).toBe(false),
    );
    expect(errorRows()).toHaveLength(1);

    store.__reset();
    observeApiSessionOwner('previous-owner');
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () =>
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, { idempotencyKey }),
      ).toBe(false),
    );
    expect(errorRows()).toHaveLength(0);
  } finally {
    observeApiSessionOwner(null);
  }
});

describe('a send error notice belongs to the attempt that produced it', () => {
  it('removes the notice once the same attempt is retried under the same key and admitted', async () => {
    apiFetch.mockRejectedValueOnce(timeout());

    await act(async () => {
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-key',
        }),
      ).toBe(false);
    });
    expect(errorRows()).toHaveLength(1);
    expect(errorRows()[0]!.content).toContain('网络请求超时');

    apiFetch.mockResolvedValueOnce(queued);
    await act(async () => {
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-key',
        }),
      ).toBe(true);
    });

    expect(errorRows()).toHaveLength(0);
    expect(store.__rows('thread-1')).toHaveLength(0);
  });

  it('settles the notice rather than leaving a deletion tombstone behind', async () => {
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => {
      await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-key',
      });
    });
    const noticeId = errorRows()[0]!.id;

    apiFetch.mockResolvedValueOnce(queued);
    await act(async () => {
      await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-key',
      });
    });

    expect(useChatStore.getState().removeThreadMessage).toHaveBeenCalledWith('thread-1', noticeId);
    expect(useChatStore.getState().clearThreadMessageDeletion).toHaveBeenCalledWith('thread-1', noticeId);
  });

  it('does not publish after an authoritative admission arrived before the HTTP timeout', async () => {
    settleAdmittedSendNotices('thread-1', ['early-admitted-attempt']);
    apiFetch.mockRejectedValueOnce(timeout());

    await act(async () => {
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'early-admitted-attempt',
        }),
      ).toBe(false);
    });

    expect(errorRows()).toHaveLength(0);
  });

  it('keeps a pending attempt admitted while History pages load older sends', async () => {
    let rejectSend!: (error: Error) => void;
    apiFetch.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );

    let sending!: Promise<boolean>;
    await act(async () => {
      sending = send('pending', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'pending-attempt',
      });
      await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled());
    });

    // The socket proves this attempt admitted while its HTTP result is unknown.
    settleAdmittedSendNotices('thread-1', ['pending-attempt']);
    // Loading older History pages keeps feeding keys; they must not evict it.
    for (let page = 0; page < 6; page += 1) {
      settleAdmittedSendNotices(
        'thread-1',
        Array.from({ length: 50 }, (_, index) => `history-${page}-${index}`),
      );
    }

    await act(async () => {
      rejectSend(timeout());
      expect(await sending).toBe(false);
    });

    expect(errorRows()).toHaveLength(0);
  });

  it('keeps a same-key retry admitted after the first timeout released its registration', async () => {
    // History already proved this attempt was admitted; the request then timed out.
    settleAdmittedSendNotices('thread-1', ['same-key-attempt']);
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => {
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'same-key-attempt',
        }),
      ).toBe(false);
    });
    expect(errorRows()).toHaveLength(0);

    // The draft is kept and retried under the same key; its timeout must not
    // republish a notice for a send the server already holds.
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => {
      expect(
        await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'same-key-attempt',
        }),
      ).toBe(false);
    });
    expect(errorRows()).toHaveLength(0);
  });

  it('still publishes a different attempt that was not admitted', async () => {
    settleAdmittedSendNotices('thread-1', ['early-admitted-attempt']);
    apiFetch.mockRejectedValueOnce(timeout());

    await act(async () => {
      await send('other', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'not-admitted-attempt',
      });
    });

    expect(errorRows()).toHaveLength(1);
    expect(errorRows()[0]!.content).toContain('网络请求超时');
  });

  it('keeps the notice when a different attempt succeeds, so a real failure stays visible', async () => {
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => {
      await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-1',
      });
    });

    apiFetch.mockResolvedValueOnce(queued);
    await act(async () => {
      expect(
        await send('hello again', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
          idempotencyKey: 'attempt-2',
        }),
      ).toBe(true);
    });

    expect(errorRows()).toHaveLength(1);
    expect(errorRows()[0]!.content).toContain('网络请求超时');
  });

  it('updates the same notice in place when the same attempt fails twice', async () => {
    apiFetch.mockRejectedValueOnce(timeout());
    await act(async () => {
      await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-key',
      });
    });

    apiFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ detail: 'boom' }),
    });
    await act(async () => {
      await send('hello', undefined, 'thread-1', undefined, undefined, undefined, undefined, {
        idempotencyKey: 'attempt-key',
      });
    });

    expect(errorRows()).toHaveLength(1);
    expect(errorRows()[0]!.content).toContain('boom');
  });
});
