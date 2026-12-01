// Regression adapted from Sonnet's independent PR7520/62f8f72a counterexamples.
// A late send receipt for conversation t1 must not drop the unsent edit being typed in conversation t2.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settleOwnedSendNotices } from '@/hooks/send-error-notice';
import { useSendMessage } from '@/hooks/useSendMessage';
import { sendHeldDraft } from '@/pdl/PdlAppHost';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { type ComposerDraft, useServerComposerDraft as candidate } from '../useServerComposerDraft';
import { act, cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/hooks/useChatCommands', () => ({ useChatCommands: () => ({ processCommand: async () => false }) }));

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

type Draft = ComposerDraft;
const empty = (): Draft => ({ text: '', images: [], contexts: [] });
const words = (text: string): Draft => ({ text, images: [], contexts: [] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const flushed = async (ms = 0) => {
  await waitFor(() => {});
  if (ms) await sleep(ms);
  await waitFor(() => {});
};

const server = new Map<string, { text: string; revision: number; contentBlocks?: unknown[]; replyTo?: string }>();
const writes: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  observeApiSessionOwner('sonnet-review-owner');
  writes.length = 0;
  server.clear();
  server.set('t1', { text: '', revision: 0 });
  server.set('t2', { text: 'older t2', revision: 3 });
  server.set('t3', { text: '', revision: 0 });
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    const id = String(path).split('/')[3]!;
    const row = server.get(id)!;
    if (!init?.method) {
      return Response.json({
        draft: row.revision ? { text: row.text, contentBlocks: row.contentBlocks, replyTo: row.replyTo } : null,
        revision: row.revision,
      });
    }
    const body = JSON.parse(String(init.body)) as {
      expectedRevision: number;
      text?: string;
      contentBlocks?: unknown[];
      replyTo?: string;
    };
    writes.push(`${init.method} ${id} ${JSON.stringify(body)}`);
    if (body.expectedRevision !== row.revision) {
      return Response.json({ code: 'DRAFT_REVISION_MISMATCH', actualRevision: row.revision }, { status: 409 });
    }
    row.revision += 1;
    row.text = init.method === 'DELETE' ? '' : (body.text ?? '');
    row.contentBlocks = init.method === 'DELETE' ? [] : body.contentBlocks;
    row.replyTo = init.method === 'DELETE' ? undefined : body.replyTo;
    return init.method === 'DELETE'
      ? Response.json({ cleared: true, revision: row.revision })
      : Response.json({ draft: { revision: row.revision } });
  });
});
afterEach(cleanup);

describe('cross-conversation admission and pending edits', () => {
  const useDraft = candidate;
  function mount(initial = empty()) {
    const state = { draft: initial, threadId: 't1', revision: 0, sendSignature: undefined as string | undefined };
    const recoveryEdited = vi.fn();
    const host: { rerender?: () => void } = {};
    const restore = vi.fn((saved: Draft) => {
      state.draft = saved;
      host.rerender?.();
    });
    const hook = renderHook(() =>
      useDraft({
        threadId: state.threadId,
        enabled: true,
        ownerMirror: true,
        draft: state.draft,
        revision: state.revision,
        sendSignature: state.sendSignature,
        onRecoveryEdit: recoveryEdited,
        restore: restore as never,
      }),
    );
    host.rerender = hook.rerender;
    const show = async (threadId: string, draft: Draft) => {
      state.threadId = threadId;
      state.draft = draft;
      state.revision += 1;
      hook.rerender();
      await flushed();
    };
    return { hook, state, show, recoveryEdited };
  }

  it.each([
    undefined,
    0,
    2,
  ])('keeps another tab draft when replaying an operation captured at revision %s', async (revision) => {
    const attempt = { key: 'already-accepted-operation', signature: 'old-message-signature' };
    const submitted = words('old message');
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, revision, attempt },
      }),
    );
    server.set('t1', { text: 'newer draft from another tab', revision: 5 });
    const { hook, state, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    expect(state.draft.text).toBe('old message');
    const retry = hook.result.current.beginSend('t1', submitted, () => true, attempt);
    const observed = retry.observed.revision;
    const heldRevision = JSON.parse(localStorage.getItem('cat-cafe:composer-edit:sonnet-review-owner:t1')!).submission
      .revision;
    await show('t1', empty());
    // The message endpoint returns its earlier admitted message for this same key,
    // without consuming the newer draft or emitting a new consumption receipt.
    await retry.settle(empty());
    expect({ text: server.get('t1')!.text, observed, heldRevision }, JSON.stringify(writes)).toEqual({
      text: 'newer draft from another tab',
      observed: revision ?? 'current',
      heldRevision: revision,
    });
  });
  it.each([
    '',
    'different words',
  ])('ends a recovered operation after editing it to %s, even if the same words are typed again', async (changed) => {
    const attempt = { key: 'lost-receipt-operation', signature: 'same-message' };
    const submitted = words('same message');
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, attempt },
      }),
    );
    const { hook, show, recoveryEdited } = mount();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBe(attempt.key);
    await show('t1', words(changed));
    await show('t1', submitted);
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBeUndefined();
    expect(recoveryEdited).toHaveBeenCalledWith('t1');
  });

  it('keeps a deliberately cleared recovered composer empty after another page opens', async () => {
    const submitted = words('same message');
    const attempt = { key: 'lost-receipt-operation', signature: 'same-message' };
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, attempt },
      }),
    );
    const { hook, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    await show('t1', empty());
    await cleanup();
    const reopened = mount();
    await reopened.hook.result.current.whenDraftReady('t1');
    await flushed();
    expect(reopened.state.draft.text).toBe('');
    expect(reopened.hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBeUndefined();
  });

  it('keeps an unchanged newly selected attachment retry under the same operation key', async () => {
    const { hook, state, show, recoveryEdited } = mount();
    await hook.result.current.whenDraftReady('t1');
    state.sendSignature = 'text-plus-selected-picture';
    await show('t1', words('see this picture'));
    const attempt = { key: 'picture-operation', signature: state.sendSignature };
    const send = hook.result.current.beginSend('t1', state.draft, () => true, attempt);
    await send.settle(); // The HTTP outcome is unknown; the original file is still selected.
    await flushed();
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBe(attempt.key);
    state.revision += 1;
    hook.rerender();
    await flushed();
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBe(attempt.key);
    expect(recoveryEdited).not.toHaveBeenCalled();
  });

  it('ends the recovered operation if a new unuploaded file is picked and removed', async () => {
    const attempt = { key: 'lost-receipt-operation', signature: 'same-message' };
    const submitted = words('same message');
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, attempt },
      }),
    );
    const { hook, state } = mount();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    state.sendSignature = 'same-message-plus-another-file';
    hook.rerender();
    await flushed();
    state.sendSignature = attempt.signature;
    hook.rerender();
    await flushed();
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBeUndefined();
  });

  it('ends the recovered operation on a committed edit before its first draft read returns', async () => {
    const attempt = { key: 'lost-receipt-operation', signature: 'same-message' };
    const submitted = words('same message');
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, attempt },
      }),
    );
    let answer = () => {};
    vi.mocked(apiFetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(Response.json({ draft: null, revision: 0 }));
        }),
    );
    const { hook, show, state } = mount(submitted);
    await flushed();
    await show('t1', empty());
    await show('t1', submitted);
    expect(hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBeUndefined();
    answer();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    expect(state.draft.text).toBe(submitted.text);
  });

  it('keeps the edit typed in t2 when t1 send receipt lands before the t2 autosave fires', async () => {
    const { hook, state, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await show('t1', words('message one'));
    const send = hook.result.current.beginSend('t1', words('message one'));

    // Owner moves on while t1 is still being accepted.
    await show('t2', empty());
    await hook.result.current.whenDraftReady('t2');
    await flushed();
    expect(state.draft.text).toBe('older t2');

    // New words in t2: the autosave timer is now armed.
    await show('t2', words('older t2 plus new words'));

    // The t1 receipt lands inside the autosave window; the host reports nothing left to send in t1.
    await send.settle(empty());
    await sleep(1500);
    await flushed();

    expect(server.get('t2')!.text, `writes: ${JSON.stringify(writes)}`).toBe('older t2 plus new words');
  });

  it('shows the t2 words again after leaving and reopening t2 (this browser mirror still holds them)', async () => {
    const { hook, state, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await show('t1', words('message one'));
    const send = hook.result.current.beginSend('t1', words('message one'));
    await show('t2', empty());
    await hook.result.current.whenDraftReady('t2');
    await flushed();
    await show('t2', words('older t2 plus new words'));
    await send.settle(empty());
    await sleep(1500);
    await flushed();

    await show('t3', empty());
    await hook.result.current.whenDraftReady('t3');
    // The host restores the browser mirror for t2 before the server read answers.
    await show('t2', words('older t2 plus new words'));
    await hook.result.current.whenDraftReady('t2');
    await sleep(900);
    await flushed();

    expect(state.draft.text, `writes: ${JSON.stringify(writes)}`).toBe('older t2 plus new words');
  });
  it('keeps words typed in t1 after its send when the owner moves to t2 before the t1 send settles', async () => {
    // t1 was autosaved before the send, as it normally is.
    server.set('t1', { text: 'message one', revision: 1 });
    const { hook, state, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await flushed();
    expect(state.draft.text).toBe('message one');
    const send = hook.result.current.beginSend('t1', words('message one'));

    // No consumption receipt: settle has to ask the server, and that request is slow.
    let answer: () => void = () => {};
    const real = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation((path, init, options) => {
      if (init?.method === 'DELETE' && String(path).includes('/t1/')) {
        return new Promise<Response>((resolve) => {
          answer = () => void real(path, init, options).then(resolve);
        });
      }
      return real(path, init, options);
    });

    await show('t1', empty()); // the host cleared what went out
    const settled = send.settle(empty());
    await flushed();
    await show('t1', words('new words in t1'));
    await show('t2', empty());
    await hook.result.current.whenDraftReady('t2');
    await sleep(50);
    await flushed();
    answer();
    await settled;
    await sleep(900);
    await flushed();

    // Reopen t1 as the host does: the browser mirror fills the composer first.
    await show('t1', words('new words in t1'));
    await hook.result.current.whenDraftReady('t1');
    await sleep(900);
    await flushed();

    const kept = Object.keys(localStorage).filter((k) => k.startsWith('cat-cafe:composer-edit:'));
    expect(
      { composer: state.draft.text, server: server.get('t1')!.text },
      `writes: ${JSON.stringify(writes)} held=${JSON.stringify(kept)}`,
    ).toEqual({ composer: 'new words in t1', server: 'new words in t1' });
  });

  it('flushes the departing active draft without replacing another conversation held behind a send', async () => {
    const { hook, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    await show('t1', words('message one'));
    const send = hook.result.current.beginSend('t1', words('message one'));
    await show('t1', words('next t1 words'));
    await show('t2', empty());
    await hook.result.current.whenDraftReady('t2');
    await flushed();
    await show('t2', words('next t2 words'));
    window.dispatchEvent(new Event('pagehide'));
    await flushed(100);
    expect(server.get('t2')?.text).toBe('next t2 words');
    // The host removes its submitted snapshot before settling, retaining this later input.
    await send.settle(words('next t1 words'));
    await flushed(100);
    expect(server.get('t1')?.text).toBe('next t1 words');
    expect(server.get('t2')?.text).toBe('next t2 words');
  });

  it.each([
    { revision: 0, accepted: true },
    { revision: 2, accepted: true },
    { revision: 0, accepted: false },
    { revision: 2, accepted: false },
  ])('reopens an unacknowledged send at revision $revision, accepted=$accepted', async ({ revision, accepted }) => {
    server.set('t1', { text: revision ? 'autosaved words' : '', revision });
    const { hook, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    const submitted = 'autosaved words plus unsaved tail';
    await show('t1', words(submitted));
    hook.result.current.beginSend('t1', words(submitted));
    if (accepted) server.set('t1', { text: '', revision: revision + 1 });
    window.dispatchEvent(new Event('pagehide'));
    await cleanup(); // a new page has no old scope, admission promise, or session-storage attempt key
    const reopened = mount();
    await reopened.hook.result.current.whenDraftReady('t1');
    await flushed(800);
    const expected = accepted ? '' : submitted;
    expect(reopened.state.draft.text).toBe(expected);
    expect(server.get('t1')?.text).toBe(expected);
  });

  it('keeps only later typing when a sent snapshot was consumed before its page received the receipt', async () => {
    server.set('t1', { text: 'sent words', revision: 2 });
    const { hook, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    hook.result.current.beginSend('t1', words('sent words'));
    await show('t1', words('sent words and later words'));
    server.set('t1', { text: '', revision: 3 });
    window.dispatchEvent(new Event('pagehide'));
    await cleanup();
    const reopened = mount();
    await reopened.hook.result.current.whenDraftReady('t1');
    await flushed(800);
    expect(reopened.state.draft.text).toBe(' and later words');
    expect(server.get('t1')?.text).toBe(' and later words');
  });

  it('keeps an unobserved operation key through remount and autosave, then retires it only on message acceptance', async () => {
    const { hook } = mount();
    const attempt = { key: 'original-operation', signature: 'submitted-content-and-target' };
    const send = hook.result.current.beginSend('t1', words('unconfirmed send'), () => true, attempt);
    expect(send.observed.revision).toBe('current');
    window.dispatchEvent(new Event('pagehide'));
    await cleanup();
    server.set('t1', { text: '', revision: 7 }); // no observed baseline, so this alone proves no message outcome
    const reopened = mount();
    await reopened.hook.result.current.whenDraftReady('t1');
    await flushed(800);
    expect(reopened.state.draft.text).toBe('unconfirmed send');
    expect(reopened.hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBe(attempt.key);
    expect(reopened.hook.result.current.recoveredAttemptKey('t1', 'changed-target')).toBeUndefined();
    await cleanup();
    const again = mount();
    await again.hook.result.current.whenDraftReady('t1');
    expect(again.hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBe(attempt.key);
    const retry = again.hook.result.current.beginSend('t1', words('unconfirmed send'), () => true, attempt);
    server.set('t1', { text: '', revision: server.get('t1')!.revision + 1 });
    await retry.settle(empty());
    expect(again.hook.result.current.recoveredAttemptKey('t1', attempt.signature)).toBeUndefined();
  });

  it('retires only submitted files, quotes and reply while persisting the later draft after a page closes', async () => {
    server.set('t1', { text: 'sent', revision: 1 });
    const oldImage = { type: 'image' as const, url: '/uploads/sent.png' };
    const newFile = {
      type: 'file' as const,
      url: '/uploads/new.txt',
      fileName: 'new.txt',
      fileSize: 4,
      mimeType: 'text/plain',
    };
    const oldQuote = { v: 1 as const, id: 'sent-quote', kind: 'thread' as const, threadId: 'source', title: 'source' };
    const newQuote = { ...oldQuote, id: 'new-quote', title: 'later' };
    const { hook, show } = mount();
    await hook.result.current.whenDraftReady('t1');
    const submitted = { text: 'sent', images: [oldImage], contexts: [oldQuote], replyTo: 'old-reply' };
    await show('t1', submitted);
    hook.result.current.beginSend('t1', submitted);
    await show('t1', {
      text: 'sent and new',
      images: [oldImage, newFile],
      contexts: [oldQuote, newQuote],
      replyTo: 'new-reply',
    });
    server.set('t1', { text: '', revision: 2 });
    window.dispatchEvent(new Event('pagehide'));
    await cleanup();
    const reopened = mount();
    await reopened.hook.result.current.whenDraftReady('t1');
    await flushed(800);
    expect(reopened.state.draft).toEqual({
      text: ' and new',
      images: [newFile],
      contexts: [newQuote],
      replyTo: 'new-reply',
    });
    expect(server.get('t1')).toMatchObject({
      text: ' and new',
      contentBlocks: [newFile, { type: 'context_attachment', attachment: newQuote }],
      replyTo: 'new-reply',
    });
  });

  it('preserves admission for a recovered draft after six older history pages', async () => {
    sessionStorage.clear();
    const owner = 'sonnet-review-owner';
    const threadId = 't1';
    const attempt = { key: '41f76e76-36ac-4f80-9eb6-7ed0c6aa556b', signature: 'old-message-signature' };
    const submitted = words('old message');
    localStorage.setItem(
      'cat-cafe:composer-edit:sonnet-review-owner:t1',
      JSON.stringify({
        draft: submitted,
        submission: { draft: submitted, attempt },
      }),
    );
    server.set('t1', { text: 'newer draft from another tab', revision: 5 });
    const { hook, state } = mount();
    await hook.result.current.whenDraftReady(threadId);
    await flushed();
    expect(state.draft.text).toBe(submitted.text);
    const recovered = hook.result.current.recoveredAttemptKey(threadId, attempt.signature);
    expect(recovered).toBe(attempt.key);
    useChatStore.setState({ currentThreadId: threadId, messages: [], queue: [], threadStates: {} });
    const sender = renderHook(() => useSendMessage(threadId));
    const from = { kind: 'user' as const, userId: owner };
    settleOwnedSendNotices(threadId, [{ clientMessageId: attempt.key, from }]);
    for (let page = 0; page < 6; page += 1) {
      settleOwnedSendNotices(
        threadId,
        Array.from({ length: 50 }, (_, i) => ({
          clientMessageId: `recovered-paging-${page}-${i}`,
          from,
        })),
      );
    }
    const existingFetch = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation((path, init, options) => {
      if (String(path) === '/api/messages') return Promise.reject(new Error('network timeout'));
      return existingFetch(path, init, options);
    });
    const keys: string[] = [];
    await act(async () => {
      expect(
        await sendHeldDraft({
          owner,
          threadId,
          signature: attempt.signature,
          keyed: true,
          recoveredAttemptKey: recovered,
          send: (key) => {
            keys.push(key);
            return sender.result.current.handleSend(
              submitted.text,
              undefined,
              threadId,
              undefined,
              undefined,
              undefined,
              undefined,
              { idempotencyKey: key },
            );
          },
          hold: () => {},
          clear: () => {},
        }),
      ).toBe(false);
    });
    expect(keys).toEqual([attempt.key]);
    expect(
      useChatStore
        .getState()
        .getThreadState(threadId)
        .messages.filter((row) => row.variant === 'error'),
    ).toEqual([]);
  });
});
