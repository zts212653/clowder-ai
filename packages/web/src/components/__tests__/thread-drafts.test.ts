// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

const load = async () => {
  const { observeApiSessionOwner } = await import('@/utils/api-session-identity');
  observeApiSessionOwner('test-owner');
  return import('../thread-drafts');
};
const quote = { v: 1 as const, id: 'ctx-a', kind: 'thread' as const, threadId: 'source', title: 'Source' };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps typing in memory, coalesces persistence, and only notifies draft presence changes', async () => {
  const drafts = await load();
  const changed = vi.fn();
  drafts.subscribeThreadDrafts(changed);
  const saved = vi.spyOn(Storage.prototype, 'setItem');
  drafts.syncDraftToStorage('thread-a', '第');
  drafts.syncDraftToStorage('thread-a', '第一');
  drafts.syncDraftToStorage('thread-a', '第一句话');
  expect(drafts.getThreadDraft('thread-a')).toBe('第一句话');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(saved).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(saved).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem('cat-cafe:thread-drafts:test-owner')!)).toEqual([['thread-a', '第一句话']]);
  drafts.syncDraftToStorage('thread-a', '第一句话还没发送');
  drafts.syncDraftToStorage('thread-a', '');
  expect(changed).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300);
  expect(localStorage.getItem('cat-cafe:thread-drafts:test-owner')).toBeNull();
});

it('flushes pending text before the page leaves and does not discard other conversations', async () => {
  const drafts = await load();
  drafts.syncDraftToStorage('thread-a', 'A');
  drafts.syncDraftToStorage('thread-b', 'B');
  window.dispatchEvent(new Event('pagehide'));
  expect(JSON.parse(localStorage.getItem('cat-cafe:thread-drafts:test-owner')!)).toEqual([
    ['thread-a', 'A'],
    ['thread-b', 'B'],
  ]);
});

it('verifies the latest default draft on an explicit reload before the typing timer fires', async () => {
  const drafts = await load();
  const key = 'cat-cafe:thread-drafts:test-owner';
  drafts.syncDraftToStorage('default', 'pending text');
  expect(localStorage.getItem(key)).toBeNull();
  expect(drafts.persistThreadDraftText('default', 'pending text')).toBe(true);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([['default', 'pending text']]);
  expect(drafts.persistThreadDraftText('default', 'newer live text')).toBe(true);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([['default', 'newer live text']]);
});

it('retries the same unmodified text on reload after a debounced write fails and storage recovers', async () => {
  const drafts = await load();
  const key = 'cat-cafe:thread-drafts:test-owner';
  const saved = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  drafts.syncDraftToStorage('default', 'unchanged text');
  expect(() => vi.advanceTimersByTime(300)).toThrow(DOMException);
  expect(localStorage.getItem(key)).toBeNull();
  expect(saved).toHaveBeenCalledTimes(1);

  expect(drafts.persistThreadDraftText('default', 'unchanged text')).toBe(true);
  expect(saved).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual([['default', 'unchanged text']]);
});

it('keeps one draft per conversation: text, quoted reply and places', async () => {
  const drafts = await load();
  drafts.syncDraftToStorage('thread-a', 'words for A');
  drafts.syncDraftToStorage('thread-b', 'words for B');
  drafts.syncReplyDraftToStorage('thread-a', { id: 'm-1', content: 'parent', senderCatId: null, threadId: 'thread-a' });
  drafts.syncContextAttachmentDraftToStorage('thread-b', [quote]);
  expect(drafts.getThreadDraft('thread-a')).toBe('words for A');
  expect(drafts.getThreadDraft('thread-b')).toBe('words for B');
  expect(drafts.threadReplyDrafts.get('thread-a')?.id).toBe('m-1');
  expect(drafts.threadReplyDrafts.has('thread-b')).toBe(false);
  expect(drafts.getContextAttachmentDraft('thread-b')).toEqual([quote]);
  expect(drafts.getContextAttachmentDraft('thread-a')).toEqual([]);
});

it('survives a reload from browser storage', async () => {
  const before = await load();
  before.syncDraftToStorage('thread-a', 'unsent words');
  before.syncReplyDraftToStorage('thread-a', { id: 'm-1', content: 'parent', senderCatId: null, threadId: 'thread-a' });
  before.syncContextAttachmentDraftToStorage('thread-a', [quote]);
  window.dispatchEvent(new Event('pagehide'));
  vi.resetModules();
  const after = await load();
  expect(after.getThreadDraft('thread-a')).toBe('unsent words');
  expect(after.threadReplyDrafts.get('thread-a')?.id).toBe('m-1');
  expect(after.getContextAttachmentDraft('thread-a')).toEqual([quote]);
  expect(after.hasPendingThreadDraft('thread-a')).toBe(true);
});

it('is cleared when the sent input writes its empty state', async () => {
  const drafts = await load();
  const changed = vi.fn();
  drafts.subscribeThreadDrafts(changed);
  drafts.syncDraftToStorage('thread-a', 'about to send');
  drafts.syncReplyDraftToStorage('thread-a', { id: 'm-1', content: 'parent', senderCatId: null, threadId: 'thread-a' });
  drafts.syncContextAttachmentDraftToStorage('thread-a', [quote]);
  drafts.syncDraftToStorage('thread-a', '');
  drafts.syncReplyDraftToStorage('thread-a', null);
  drafts.syncContextAttachmentDraftToStorage('thread-a', []);
  expect(drafts.hasPendingThreadDraft('thread-a')).toBe(false);
  expect(localStorage.getItem('cat-cafe:thread-drafts:test-owner')).toBeNull();
  expect(localStorage.getItem('cat-cafe:thread-reply-drafts:test-owner')).toBeNull();
  expect(localStorage.getItem('cat-cafe:thread-context-attachment-drafts:test-owner')).toBeNull();
  expect(changed).toHaveBeenCalledTimes(1);
});

it('keeps draft text, attachments and replies separate on account switches and returns', async () => {
  const drafts = await load();
  const { observeApiSessionOwner } = await import('@/utils/api-session-identity');
  const file = new File(['first'], 'first.txt');
  drafts.syncDraftToStorage('thread-a', 'first owner text');
  drafts.syncReplyDraftToStorage('thread-a', {
    id: 'old',
    content: 'first reply',
    senderCatId: null,
    threadId: 'thread-a',
  });
  drafts.syncContextAttachmentDraftToStorage('thread-a', [quote]);
  drafts.threadImageDrafts.set('thread-a', [file]);

  observeApiSessionOwner('second');
  expect(drafts.getThreadDraft('thread-a')).toBe('');
  expect(drafts.getContextAttachmentDraft('thread-a')).toEqual([]);
  expect(drafts.threadReplyDrafts.get('thread-a')).toBeUndefined();
  expect(drafts.threadImageDrafts.get('thread-a')).toBeUndefined();
  drafts.syncDraftToStorage('thread-a', 'second owner text');

  observeApiSessionOwner('test-owner');
  expect(drafts.getThreadDraft('thread-a')).toBe('first owner text');
  expect(drafts.getContextAttachmentDraft('thread-a')).toEqual([quote]);
  expect(drafts.threadReplyDrafts.get('thread-a')?.id).toBe('old');
  expect(drafts.threadImageDrafts.get('thread-a')).toEqual([file]);
});

it('switches all draft maps and notifies later subscribers when the old text cannot be persisted', async () => {
  const drafts = await load();
  const { apiSessionIdentity, observeApiSessionOwner } = await import('@/utils/api-session-identity');
  const threadId = 'default';
  localStorage.setItem('cat-cafe:thread-drafts:second', JSON.stringify([[threadId, 'new owner text']]));
  drafts.syncDraftToStorage(threadId, 'old owner pending text');
  drafts.syncReplyDraftToStorage(threadId, { id: 'old', content: 'old reply', senderCatId: null, threadId });
  drafts.syncContextAttachmentDraftToStorage(threadId, [quote]);
  drafts.threadImageDrafts.set(threadId, [new File(['old'], 'old.txt')]);
  const identityChanged = vi.fn();
  const draftChanged = vi.fn();
  const contextChanged = vi.fn();
  apiSessionIdentity.subscribe(identityChanged);
  drafts.subscribeThreadDrafts(draftChanged);
  drafts.subscribeContextAttachmentDrafts(contextChanged);
  const saved = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });

  expect(() => observeApiSessionOwner('second')).not.toThrow();

  expect(drafts.getThreadDraft(threadId)).toBe('new owner text');
  expect(drafts.threadReplyDrafts.has(threadId)).toBe(false);
  expect(drafts.threadImageDrafts.has(threadId)).toBe(false);
  expect(drafts.getContextAttachmentDraft(threadId)).toEqual([]);
  expect(identityChanged).toHaveBeenCalledOnce();
  expect(draftChanged).toHaveBeenCalledOnce();
  expect(contextChanged).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(300);
  expect(saved).toHaveBeenCalledExactlyOnceWith(
    'cat-cafe:thread-drafts:test-owner',
    JSON.stringify([[threadId, 'old owner pending text']]),
  );
});

it('offers legacy records for explicit recovery while keeping the account maps and old keys untouched', async () => {
  const threadId = 'thread-a';
  const reply = { id: 'm-1', content: 'parent', senderCatId: null, threadId };
  const legacy = {
    'cat-cafe:thread-drafts': [[threadId, 'unsent offline words']],
    'cat-cafe:thread-reply-drafts': [[threadId, reply]],
    'cat-cafe:thread-context-attachment-drafts': [[threadId, [quote]]],
  };
  Object.entries(legacy).forEach(([key, value]) => localStorage.setItem(key, JSON.stringify(value)));
  const drafts = await load();
  const { apiSessionIdentity, observeApiSessionOwner } = await import('@/utils/api-session-identity');
  const { apiFetch } = await import('@/utils/api-client');
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    Response.json({ id: path === '/api/threads/default' ? 'default' : threadId, createdBy: 'test-owner' }),
  );
  expect(drafts.hasLegacyThreadDraft(threadId)).toBe(true);
  expect(drafts.hasPendingThreadDraft(threadId)).toBe(false);
  const owner = apiSessionIdentity.getSnapshot();
  expect(await drafts.readVerifiedLegacyThreadDraft(threadId, owner)).toEqual({
    text: 'unsent offline words',
    contexts: [quote],
    reply,
  });

  observeApiSessionOwner('second');
  expect(await drafts.readVerifiedLegacyThreadDraft(threadId, owner)).toBeUndefined();
  expect(await drafts.readVerifiedLegacyThreadDraft(threadId, apiSessionIdentity.getSnapshot())).toBeUndefined();
  expect(drafts.hasPendingThreadDraft(threadId)).toBe(false);
  Object.entries(legacy).forEach(([key, value]) => expect(localStorage.getItem(key)).toBe(JSON.stringify(value)));
});
