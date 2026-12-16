import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

/**
 * The engine loads before the host mounts, and the host publishes every snapshot to
 * window.clowderChat.update. While start() is still preparing the first paint the engine cannot
 * draw, so chatUpdate must not diff every snapshot: start() and the boot flush read the live port
 * once. This loads the real chatUpdate/flush block from the shipped script.
 */
function loadChatUpdate() {
  const source = readFileSync('public/pdl-app/chat.js', 'utf8');
  const from = source.indexOf('let CHAT_STARTED = false;');
  const to = source.indexOf('window.clowderChat = {', from);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  const block = source.slice(from, to);
  expect(block).toContain('function chatUpdate(port)');

  const receiveSidebar = vi.fn(() => ({ added: [], changed: [], removed: [], orderChanged: false, fields: [] }));
  const receiveChatData = vi.fn((): string[] => ['chat']);
  const streamTextAppend = vi.fn(() => false);
  const chatDataRender = vi.fn();
  const navStale = vi.fn();
  const jumpDrop = vi.fn();
  const go = vi.fn();
  const deps = {
    chatPort: undefined as unknown,
    CS: undefined as unknown,
    chatMessageIndex: new Map(),
    S: { thread: 'current', route: 'chat', navW: 0, ws: { recallFor: null, recallPages: 0 } },
    pdlTrack: (state: unknown) => state,
    receiveSidebar,
    receiveChatData,
    streamTextAppend,
    chatDataRender,
    navStale,
    jumpDrop,
    document: { getElementById: () => null },
    COMPOSING_FIELDS: new Set(),
    newConversationRequested: false,
    ENGINE_PARTS: { mainPage: () => false },
    go,
    sidebarThreadRouteChanged: () => null,
    sidebarThreadTiming: null,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    performance: { clearMeasures: vi.fn(), measure: vi.fn() },
    window: { location: { pathname: '/' } },
  };
  const api = new Function(
    ...Object.keys(deps),
    `${block}\nreturn {
      update: chatUpdate,
      setPort: function (port) { chatPort = port; },
      setStarted: function () { CHAT_STARTED = true; },
      isStarted: function () { return CHAT_STARTED; },
      bootPending: function () { return typeof bootDataPending === 'boolean' ? bootDataPending : false; },
      flushBootData: typeof flushBootData === 'function' ? flushBootData : null,
    };`,
  )(...Object.values(deps)) as {
    update: (port?: unknown) => void;
    setPort: (port: unknown) => void;
    setStarted: () => void;
    isStarted: () => boolean;
    bootPending: () => boolean;
    flushBootData: (() => void) | null;
  };
  return { api, receiveSidebar, receiveChatData, chatDataRender };
}

function port(threadId: string, data: unknown) {
  return {
    threadId,
    state: { draft: {} },
    sidebarData: { threadId },
    data,
    navResize: { width: () => 240 },
  };
}

it('does not parse a snapshot published before start() can draw', () => {
  const h = loadChatUpdate();
  const first = port('current', { chat: { threadId: 'current', messages: [{ id: 'm1' }] } });
  h.api.setPort(first);
  h.receiveSidebar.mockClear();
  h.receiveChatData.mockClear();

  h.api.update(port('current', { chat: { threadId: 'current', messages: [{ id: 'm1' }, { id: 'm2' }] } }));

  expect(h.api.isStarted()).toBe(false);
  expect(h.receiveSidebar).not.toHaveBeenCalled();
  expect(h.receiveChatData).not.toHaveBeenCalled();
  expect(h.chatDataRender).not.toHaveBeenCalled();
  expect(h.api.bootPending()).toBe(true);
});

it('keeps the latest pre-start snapshot for the boot flush instead of dropping it', () => {
  const h = loadChatUpdate();
  const latest = port('current', { chat: { threadId: 'current', messages: [{ id: 'm3' }] } });
  h.api.setPort(latest);
  h.receiveSidebar.mockClear();
  h.receiveChatData.mockClear();
  h.api.update(latest);

  expect(h.api.flushBootData).toBeTypeOf('function');
  h.api.flushBootData?.();

  expect(h.receiveSidebar).toHaveBeenCalledTimes(1);
  expect(h.receiveChatData).toHaveBeenCalledTimes(1);
  expect(h.receiveChatData).toHaveBeenCalledWith(latest.data);
  expect(h.api.bootPending()).toBe(false);
});

it('keeps the first delayed update after start() instead of deduplicating it away', () => {
  const h = loadChatUpdate();
  const first = port('current', { chat: { threadId: 'current', messages: [{ id: 'm1' }] } });
  h.api.setPort(first);
  h.api.setStarted();
  h.api.update(first);

  expect(h.receiveSidebar).toHaveBeenCalledTimes(1);
  expect(h.receiveChatData).toHaveBeenCalledTimes(1);
  expect(h.receiveChatData).toHaveBeenCalledWith(first.data);
  expect(h.chatDataRender).toHaveBeenCalledTimes(1);
});

it('renders the remounted port snapshot and the next immediate interaction after it', () => {
  const h = loadChatUpdate();
  h.api.setPort(port('current', { chat: { threadId: 'current', messages: [] } }));
  h.api.setStarted();
  h.receiveChatData.mockReturnValueOnce([]);
  h.api.update(port('current', {}));
  expect(h.receiveChatData).toHaveBeenCalledWith({});
  expect(h.chatDataRender).not.toHaveBeenCalled();

  h.api.update(port('current', { chat: { threadId: 'current', messages: [{ id: 'm2' }] } }));
  expect(h.receiveChatData).toHaveBeenLastCalledWith({
    chat: { threadId: 'current', messages: [{ id: 'm2' }] },
  });
  expect(h.chatDataRender).toHaveBeenCalledTimes(1);
});
