// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '@/stores/chatStore';
import { restoreMessageScrollAnchor } from '@/utils/scrollToMessage';
import {
  decodeTrajectoryOriginRef,
  encodeTrajectoryOriginRef,
  hydrateInvocationTrajectoryFromCurrentUrl,
  readTrajectoryTarget,
  restoreTrajectoryOrigin,
} from '../trajectory-navigation';

describe('F299 typed trajectory origin navigation', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/thread/thread-a?workspaceMode=trajectory&inv=inv-a');
    useChatStore.setState({ currentThreadId: 'thread-a', rightPanelOpen: true, workspaceMode: 'trajectory' });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('round-trips a message origin without copying source content', () => {
    const message = {
      kind: 'message' as const,
      threadId: 'thread-message',
      messageId: 'message-17',
      viewportOffsetPx: 42,
    };
    expect(decodeTrajectoryOriginRef(encodeTrajectoryOriginRef(message))).toEqual(message);
    expect(encodeTrajectoryOriginRef(message)).not.toContain('source content');
  });

  it('ignores an origin from the retired Eval page in an old link', () => {
    const oldLink = 'eval:{"threadId":"thread-eval","eventId":"verdict-a","viewportOffsetPx":18}';
    expect(decodeTrajectoryOriginRef(oldLink)).toBeUndefined();
    const target = readTrajectoryTarget(
      new URL(`http://localhost/thread/thread-a?inv=inv-a&origin=${encodeURIComponent(oldLink)}`),
    );
    expect(target).toEqual({ invocationId: 'inv-a' });
  });

  it('rejects malformed origin and treats a direct link as source-less detail', () => {
    expect(decodeTrajectoryOriginRef('message:{broken')).toBeUndefined();
    const target = readTrajectoryTarget(
      new URL('http://localhost/thread/thread-a?workspaceMode=trajectory&inv=inv-direct'),
    );
    expect(target).toEqual({ invocationId: 'inv-direct' });
  });

  it('hydrates a source-less direct link into the visible Workspace host', () => {
    window.history.replaceState({}, '', '/thread/thread-a?workspaceMode=trajectory&inv=inv-direct');
    useChatStore.setState({ rightPanelMode: 'status', rightPanelOpen: false, workspaceMode: 'dev' });

    expect(hydrateInvocationTrajectoryFromCurrentUrl()).toEqual({
      invocationId: 'inv-direct',
    });
    expect(useChatStore.getState()).toMatchObject({
      rightPanelMode: 'workspace',
      rightPanelOpen: true,
      workspaceMode: 'trajectory',
    });
  });

  it('restores an exact message identity and viewport offset', () => {
    const chat = document.createElement('div');
    chat.dataset.chatContainer = '';
    chat.scrollTop = 100;
    chat.getBoundingClientRect = () => ({ top: 0, bottom: 500 }) as DOMRect;
    const boundary = document.createElement('div');
    boundary.dataset.messageViewportId = 'message-17';
    boundary.getBoundingClientRect = () => ({ top: 300 - chat.scrollTop, bottom: 340 - chat.scrollTop }) as DOMRect;
    const message = document.createElement('div');
    message.dataset.messageId = 'message-17';
    boundary.appendChild(message);
    chat.appendChild(boundary);
    document.body.appendChild(chat);

    restoreTrajectoryOrigin({
      kind: 'message',
      threadId: 'thread-a',
      messageId: 'message-17',
      viewportOffsetPx: 40,
    });

    expect(chat.scrollTop).toBe(260);
    expect(useChatStore.getState().rightPanelOpen).toBe(false);
    expect(new URL(window.location.href).searchParams.get('inv')).toBeNull();
  });

  it('stops after the bounded retry budget when layout cannot reach the requested message offset', () => {
    const chat = document.createElement('div');
    chat.dataset.chatContainer = '';
    let scrollTop = 100;
    Object.defineProperty(chat, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (next: number) => {
        scrollTop = Math.min(next, 180);
      },
    });
    chat.getBoundingClientRect = () => ({ top: 0, bottom: 500 }) as DOMRect;
    const boundary = document.createElement('div');
    boundary.dataset.messageViewportId = 'message-clamped';
    boundary.getBoundingClientRect = () => ({ top: 300 - chat.scrollTop, bottom: 340 - chat.scrollTop }) as DOMRect;
    const message = document.createElement('div');
    message.dataset.messageId = 'message-clamped';
    boundary.appendChild(message);
    chat.appendChild(boundary);
    document.body.appendChild(chat);
    const anchor = { messageId: 'message-clamped', viewportOffsetPx: 40 };

    expect(restoreMessageScrollAnchor(chat, anchor)).toBe(false);
    scrollTop = 100;
    vi.mocked(window.requestAnimationFrame).mockClear();

    restoreTrajectoryOrigin({ kind: 'message', threadId: 'thread-a', ...anchor });

    expect(chat.scrollTop).toBe(180);
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(12);
    expect(useChatStore.getState().rightPanelOpen).toBe(false);
  });
});
