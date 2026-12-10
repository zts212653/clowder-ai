import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freshIntent } from '../new-conversation-hydration';
import { _resetNewConversationIntentDbForTests, clearNewConversationIntent } from '../new-conversation-intent-store';
import { useNewConversationAdmissionSend } from '../use-new-conversation-admission-send';
import { type NewConversationAdmission, useNewConversationAdmission } from '../useNewConversationAdmission';

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/utils/sidebar-thread-snapshot', () => ({
  invalidateSidebarProjection: vi.fn(async () => undefined),
}));

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useNewConversationAdmissionSend>;
let options: Parameters<typeof useNewConversationAdmissionSend>[0];

function Host() {
  latest = useNewConversationAdmissionSend(options);
  return null;
}

async function waitForAct(assertion: () => void) {
  await vi.waitFor(async () => {
    await act(async () => Promise.resolve());
    assertion();
  });
}

beforeEach(() => {
  options = {
    intentRef: { current: freshIntent('/isolated') },
    draftRef: { current: { text: 'draft', files: [], contextAttachments: [] } },
    saveSnapshot: vi.fn(async () => undefined),
    submit: vi.fn(async () => true),
    setPhasePreparing: vi.fn(),
    setPrepareFailed: vi.fn(),
    setPreparationCancelled: vi.fn(),
    setLocalSaveFailed: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it('cancels while waiting for the save and never submits on late completion', async () => {
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const wait = async () => {
    waiting = true;
    await gate.promise;
  };
  options.saveSnapshot = wait;
  act(() => root.render(<Host />));
  let sending = Promise.resolve(true);
  let result: boolean | undefined;
  try {
    act(() => {
      sending = latest.send({ content: 'draft' });
      void sending.then((value) => (result = value));
    });
    await waitForAct(() => expect(waiting).toBe(true));
    act(() => expect(latest.cancelPreparation()).toBe(true));
    await waitForAct(() => expect(result).toBe(false));
    expect(latest.preparing).toBe(false);
    expect(options.setPreparationCancelled).toHaveBeenCalledOnce();
    expect(options.setPrepareFailed).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      gate.resolve();
      await sending;
    });
  }
  expect(options.submit).not.toHaveBeenCalled();
});

it('does not let an old cancelled attempt unlock a later send', async () => {
  const oldSave = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<boolean>();
  options.saveSnapshot = vi
    .fn()
    .mockImplementationOnce(() => oldSave.promise)
    .mockResolvedValue(undefined);
  options.submit = vi.fn(() => delivery.promise);
  act(() => root.render(<Host />));
  let first = Promise.resolve(true);
  let second = Promise.resolve(false);
  try {
    act(() => {
      first = latest.send({ content: 'old request' });
    });
    act(() => latest.cancelPreparation());
    await act(async () => expect(await first).toBe(false));
    act(() => {
      second = latest.send({ content: 'new request' });
    });
    await waitForAct(() => expect(options.submit).toHaveBeenCalledOnce());
    await act(async () => {
      oldSave.resolve();
    });
    expect(latest.isAdmissionPending()).toBe(true);
    expect(latest.cancelPreparation()).toBe(false);
    expect(options.submit).toHaveBeenCalledWith({ content: 'new request' });
  } finally {
    await act(async () => {
      oldSave.resolve();
      delivery.resolve(true);
      await Promise.all([first, second]);
    });
  }
  expect(latest.isAdmissionPending()).toBe(false);
  expect(options.submit).toHaveBeenCalledOnce();
});

it('unlocks member selection, exposes backend rejection message, and supports resend or reset after 409 ROUTING_TARGET_UNAVAILABLE (#2378)', async () => {
  const navigated: string[] = [];
  const onNavigate = (id: string) => {
    navigated.push(id);
  };
  let admission!: NewConversationAdmission;
  function AdmissionHost() {
    admission = useNewConversationAdmission(onNavigate);
    return null;
  }

  let messageAttempt = 0;
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/session') {
      return new Response(JSON.stringify({ userId: 'owner-2378' }), { status: 200 });
    }
    if (url === '/api/threads' && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'thread-2378' }), { status: 201 });
    }
    if (url === '/api/threads/thread-2378' && init?.method === 'PATCH') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url === '/api/messages' && init?.method === 'POST') {
      messageAttempt += 1;
      if (messageAttempt === 1) {
        return new Response(
          JSON.stringify({
            code: 'ROUTING_TARGET_UNAVAILABLE',
            error: '指定角色当前不可用，且没有有效接替成员，请选择可用角色后再发送。',
          }),
          { status: 409 },
        );
      }
      return new Response(JSON.stringify({ status: 'queued' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });

  try {
    act(() => root.render(<AdmissionHost />));
    await waitForAct(() => expect(admission.ready).toBe(true));

    act(() => admission.updatePreferredCats(['offline-cat']));
    let accepted = true;
    await act(async () => {
      accepted = await admission.send({ content: '第一句', explicitTargetCats: ['offline-cat'] });
    });

    expect(accepted).toBe(false);
    expect(admission.phase).toBe('send_failed');
    expect(admission.busy).toBe(false);
    expect(admission.optionsLocked).toBe(false);
    expect(admission.sendError).toBe('指定角色当前不可用，且没有有效接替成员，请选择可用角色后再发送。');

    act(() => admission.updatePreferredCats(['online-cat']));
    expect(admission.intent?.preferredCats).toEqual(['online-cat']);

    await act(async () => {
      accepted = await admission.send({ content: '第一句', explicitTargetCats: ['online-cat'] });
    });
    expect(accepted).toBe(true);
    expect(navigated).toEqual(['thread-2378']);
    expect(apiFetchMock.mock.calls.filter(([u, i]) => u === '/api/threads' && i?.method === 'POST')).toHaveLength(1);

    // Also verify resetAdmission() brings an interrupted attempt back to a clean home state.
    messageAttempt = 0;
    await act(async () => {
      await admission.resetAdmission();
    });
    await act(async () => {
      accepted = await admission.send({ content: '第二次失败', explicitTargetCats: ['offline-cat'] });
    });
    expect(accepted).toBe(false);
    expect(admission.intent?.createdThreadId).toBe('thread-2378');
    await act(async () => {
      await admission.resetAdmission();
    });
    expect(admission.phase).toBe('idle');
    expect(admission.sendError).toBeNull();
    expect(admission.intent?.creationStarted).toBe(false);
    expect(admission.intent?.createdThreadId).toBeUndefined();
  } finally {
    await clearNewConversationIntent('owner-2378');
    _resetNewConversationIntentDbForTests();
  }
});
