import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceChatRevealProvider } from '@/components/workbench/WorkspaceChatReveal';
import { useChatStore } from '@/stores/chatStore';
import { __resetMessageSourceForTest } from '@/utils/entrusted-message-source';
import { __resetPendingTeleportForTest, peekPendingTeleport } from '@/utils/teleport';
import { HtmlWidgetBlock } from '../HtmlWidgetBlock';
import { HtmlWidgetNavigationGate, resolveWidgetNavigation } from '../HtmlWidgetNavigationGate';

Object.assign(globalThis, { React });

describe('opaque widget navigation requests', () => {
  const origin = 'https://cafe.clowder-ai.com';
  it('allows only explicit source messages, OSM objects and local preview pages', () => {
    expect(resolveWidgetNavigation('/thread/thread_test?messageId=msg-1', origin)?.href).toBe(
      `${origin}/thread/thread_test?message=msg-1`,
    );
    expect(resolveWidgetNavigation('/thread/thread_test?message=msg-1', origin)?.href).toBe(
      `${origin}/thread/thread_test?message=msg-1`,
    );
    for (const message of ['', 'invalid:coordinate', 'x'.repeat(201)]) {
      expect(resolveWidgetNavigation(`/thread/thread_test?message=${message}`, origin)).toBeNull();
    }
    expect(resolveWidgetNavigation('https://www.openstreetmap.org/way/123', origin)?.label).toBe('打开地图');
    expect(resolveWidgetNavigation(`http://127.0.0.1:5176/?asset=${'a'.repeat(64)}`, origin)?.label).toBe(
      '打开本机页面',
    );
    for (const href of [
      'javascript:alert(1)',
      '//evil.test/thread/thread_test',
      '/thread/thread_test?messageId=1&next=https://evil.test',
      '/thread/thread_test#x',
      'https://evil.test/',
      'https://www.openstreetmap.org/user/me',
      'http://127.0.0.1:3004/',
      'http://127.0.0.1:6399/',
      'http://127.0.0.1:5176/api/secrets',
      'http://user@127.0.0.1:5176/',
      'http://127.0.0.1:5176/?asset=bad',
    ]) {
      expect(resolveWidgetNavigation(href, origin), href).toBeNull();
    }
  });

  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    __resetMessageSourceForTest();
    __resetPendingTeleportForTest();
    sessionStorage.clear();
    useChatStore.getState().setCurrentThread('thread_current');
    window.history.replaceState(null, '', '/thread/thread_current');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    __resetMessageSourceForTest();
    __resetPendingTeleportForTest();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('requires the current opaque frame and a separate native user action', () => {
    const iframeRef = createRef<HTMLIFrameElement>();
    const mount = (contentKey: string) =>
      act(() =>
        root.render(
          <>
            <iframe ref={iframeRef} title="fixture" sandbox="allow-scripts" />
            <HtmlWidgetNavigationGate iframeRef={iframeRef} contentKey={contentKey} />
          </>,
        ),
      );
    mount('r1');
    const request = { type: 'cat-cafe:html-widget-navigation', v: 1, href: '/thread/thread_test?messageId=msg-1' };
    const send = (source: MessageEventSource | null, eventOrigin = 'null', data = request) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { source, origin: eventOrigin, data }));
      });
    send(window);
    const source = iframeRef.current?.contentWindow ?? null;
    expect(source).not.toBeNull();
    send(source, window.location.origin);
    send(source, 'null', { ...request, v: 2 });
    expect(container.querySelector('[data-widget-navigation]')).toBeNull();
    send(source);
    const link = container.querySelector<HTMLAnchorElement>('[data-widget-navigation] a');
    expect(link?.getAttribute('href')).toBe(`${window.location.origin}/thread/thread_test?message=msg-1`);
    expect(link?.target).toBe('');
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
    act(() => container.querySelector<HTMLButtonElement>('[data-widget-navigation] button')?.click());
    expect(container.querySelector('[data-widget-navigation]')).toBeNull();
    send(source);
    mount('r2');
    expect(container.querySelector('[data-widget-navigation]')).toBeNull();
  });

  it.each([
    ['chat', 'thread_current', 'message'],
    ['chat', 'thread_other', 'messageId'],
    ['workspace', 'thread_current', 'messageId'],
    ['workspace', 'thread_other', 'message'],
  ] as const)('opens a source in place from %s to %s after host confirmation', (presentation, threadId, parameter) => {
    const revealChat = vi.fn();
    act(() =>
      root.render(
        <WorkspaceChatRevealProvider threadId="thread_current" onReveal={revealChat}>
          <HtmlWidgetBlock
            presentation={presentation}
            block={{ id: 'source-fixture', kind: 'html_widget', v: 1, html: '<p>Reference</p>' }}
          />
        </WorkspaceChatRevealProvider>,
      ),
    );
    const frame = container.querySelector('iframe');
    expect(frame?.contentWindow).toBeTruthy();
    act(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame?.contentWindow ?? null,
          origin: 'null',
          data: { type: 'cat-cafe:html-widget-navigation', v: 1, href: `/thread/${threadId}?${parameter}=msg-1` },
        }),
      ),
    );
    expect(window.location.pathname).toBe('/thread/thread_current');
    expect(peekPendingTeleport(threadId)).toBeNull();
    expect(revealChat).not.toHaveBeenCalled();
    const link = container.querySelector<HTMLAnchorElement>('[data-widget-navigation] a');
    expect(link?.textContent).toContain('打开原消息');
    expect(link?.target).toBe('');
    act(() => link?.click());
    expect(window.location.pathname).toBe(`/thread/${threadId}`);
    expect(peekPendingTeleport(threadId)).toMatchObject({ threadId, messageId: 'msg-1' });
    expect(revealChat).toHaveBeenCalledTimes(threadId === 'thread_current' ? 1 : 0);
    expect(container.querySelector('[data-widget-navigation]')).toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it.each([
    ['chat', 'https://www.openstreetmap.org/way/123', '打开地图'],
    ['workspace', 'https://www.openstreetmap.org/way/123', '打开地图'],
    ['chat', 'http://127.0.0.1:5176/', '打开本机页面'],
    ['workspace', 'http://127.0.0.1:5176/', '打开本机页面'],
  ] as const)('keeps %s %s opening in a separate page', (presentation, href, label) => {
    act(() =>
      root.render(
        <HtmlWidgetBlock
          presentation={presentation}
          block={{
            id: 'source-fixture',
            kind: 'html_widget',
            v: 1,
            html: '<p>Reference</p>',
          }}
        />,
      ),
    );
    const frame = container.querySelector('iframe');
    expect(frame?.contentWindow).toBeTruthy();
    act(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame?.contentWindow ?? null,
          origin: 'null',
          data: { type: 'cat-cafe:html-widget-navigation', v: 1, href },
        }),
      ),
    );
    const link = container.querySelector<HTMLAnchorElement>('[data-widget-navigation] a');
    expect(link?.textContent).toContain(label);
    expect(link?.href).toBe(href);
    expect(link?.target).toBe('_blank');
    expect(link?.rel).toBe('noopener noreferrer');
    expect(peekPendingTeleport('thread_current')).toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  });
});
