import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveChatThreadHref } from '@/components/ChatWorkspaceLink';
import { MarkdownContent } from '@/components/MarkdownContent';
import { useChatStore } from '@/stores/chatStore';
import { __resetMessageSourceForTest } from '@/utils/entrusted-message-source';
import { __resetPendingTeleportForTest, peekPendingTeleport } from '@/utils/teleport';

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));
vi.mock('@/utils/api-client', () => ({ API_URL: 'http://localhost:3004', apiFetch: apiFetchMock }));

describe('same-app message coordinates', () => {
  it('keeps the exact thread, message and optional block separate', () => {
    expect(resolveChatThreadHref('/thread/thread_source')).toEqual({ threadId: 'thread_source' });
    expect(resolveChatThreadHref('/thread/default?message=message_1')).toEqual({
      threadId: 'default',
      messageId: 'message_1',
    });
    expect(resolveChatThreadHref('/thread/legacy-thread?message=message_1')).toEqual({
      threadId: 'legacy-thread',
      messageId: 'message_1',
    });
    expect(resolveChatThreadHref('/thread/thread_source?message=0001795288347557-000992-ded2a0b6')).toEqual({
      threadId: 'thread_source',
      messageId: '0001795288347557-000992-ded2a0b6',
    });
    expect(resolveChatThreadHref('/thread/thread_target?block=card_1&message=message_1')).toEqual({
      threadId: 'thread_target',
      messageId: 'message_1',
      blockId: 'card_1',
    });
  });

  it.each([
    'https://example.com/thread/thread_target?message=m',
    '//example.com/thread/thread_target?message=m',
    '/thread/thread_target?message=',
    '/thread/thread_target?message=m&message=n',
    '/thread/thread_target?message=m&block=a&block=b',
    '/thread/thread_target?block=a',
    '/thread/thread_target?message=m&action=approve',
    '/thread/thread_target?message=m#fragment',
    '/thread/thread_target?message=m%2Fn',
    '/thread/thread_target?message=m%23n',
    '/thread/thread_target?message=m&block=',
    '/thread/thread_target%2Fother?message=m',
    '/thread/thread_%ZZ?message=m',
    '/thread/thread.file?message=m',
    `/thread/${'t'.repeat(201)}?message=m`,
    `/thread/thread_target?message=${'m'.repeat(201)}`,
  ])('rejects ambiguous or non-coordinate href %s', (href) => {
    expect(resolveChatThreadHref(href)).toBeNull();
  });
});

describe('message-scoped Markdown thread navigation', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    apiFetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ groups: [] })));
    __resetPendingTeleportForTest();
    __resetMessageSourceForTest();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/thread/thread_source');
    useChatStore.setState({ currentThreadId: 'thread_source', currentProjectPath: '/repo' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    __resetPendingTeleportForTest();
    __resetMessageSourceForTest();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    useChatStore.setState({ currentThreadId: 'default', currentProjectPath: 'default' });
  });

  function render(content: string) {
    act(() =>
      root.render(
        <div data-message-id="source-message">
          <MarkdownContent content={content} referenceThreadId="thread_source" disableCommandPrefix />
        </div>,
      ),
    );
  }
  function click(label = '原话', init: MouseEventInit = {}) {
    const anchor = [...container.querySelectorAll('a')].find((node) => node.textContent === label);
    expect(
      anchor,
      'The actual message renderer retains a native link, rather than a file reference label',
    ).toBeTruthy();
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
    act(() => {
      anchor?.dispatchEvent(event);
    });
    return { anchor, event };
  }

  it.each([
    'thread_source',
    'thread_target',
  ])('hands %s to the existing reading owner, including unloaded messages', (thread) => {
    render(`依据：[原话](/thread/${thread}?message=older_message&block=card_1)`);
    const { event } = click();
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe(`/thread/${thread}`);
    expect(peekPendingTeleport(thread)).toMatchObject({
      threadId: thread,
      messageId: 'older_message',
      sourceAction: { blockId: 'card_1' },
    });
    expect(useChatStore.getState().currentThreadId).toBe('thread_source');
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('keeps ordinary thread navigation usable in real message scope', () => {
    render('[原话](/thread/thread_target)');
    click();
    expect(window.location.pathname).toBe('/thread/thread_target');
    expect(peekPendingTeleport('thread_target')).toBeNull();
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('keeps the default lobby route and its native message href distinct', () => {
    render('[原话](/thread/default?message=older_message)');
    const { anchor, event } = click();
    expect(anchor?.getAttribute('href')).toBe('/thread/default?message=older_message');
    expect(event.defaultPrevented).toBe(false);
    expect(peekPendingTeleport('default')).toBeNull();
    render('[原话](/thread/default)');
    const plain = click();
    expect(plain.anchor?.getAttribute('href')).toBe('/');
    expect(window.location.pathname).toBe('/');
  });

  it('leaves a modified click native, with its complete deep link intact', () => {
    render('[原话](/thread/thread_target?message=older_message)');
    const { anchor, event } = click('原话', { metaKey: true });
    expect(anchor?.getAttribute('href')).toBe('/thread/thread_target?message=older_message');
    expect(event.defaultPrevented).toBe(false);
    expect(peekPendingTeleport('thread_target')).toBeNull();
    expect(window.location.pathname).toBe('/thread/thread_source');
  });

  it('gives native/copy navigation the same decoded coordinate as an ordinary click', () => {
    render('[原话](/thread/thread_%74arget?block=%63ard_1&message=older%5Fmessage)');
    const { anchor, event } = click('原话', { metaKey: true });
    expect(anchor?.getAttribute('href')).toBe('/thread/thread_target?message=older_message&block=card_1');
    expect(event.defaultPrevented).toBe(false);
    expect(peekPendingTeleport('thread_target')).toBeNull();
  });
});
