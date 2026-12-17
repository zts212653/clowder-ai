// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { pushThreadRouteWithHistory } from '@/components/ThreadSidebar/thread-navigation';

/**
 * DEF-023: the sidebar click used to wait for the host thread action (and the heavy read it starts) before showing the
 * chosen conversation. The selected row + header title must move synchronously, and only then may the read start.
 */
function loadThreadSwitch() {
  const source = readFileSync('public/pdl-app/chat.js', 'utf8');
  const from = source.indexOf('function chatThreadSelection');
  const to = source.indexOf('A.threadOpen = A.thread;') + 'A.threadOpen = A.thread;'.length;
  const block = source.slice(from, to);
  expect(from).toBeGreaterThan(-1);
  expect(block).toContain('function chatThreadHeader');
  expect(block).toContain('function chatShowThreadShell');
  return new Function(
    'A',
    'S',
    'sidebarData',
    'chatPort',
    'chatAction',
    'document',
    'requestAnimationFrame',
    'sidebarThreadTiming',
    'notifyThreadRoute',
    'location',
    'performance',
    `${block}\nreturn { A, chatThreadHeader };`,
  ) as (...args: unknown[]) => {
    A: Record<string, (args: unknown, el?: HTMLElement) => Promise<boolean>>;
    chatThreadHeader: (b: object) => object;
  };
}

function harness(action: (name: string, args: { id: string }) => Promise<boolean>) {
  document.body.innerHTML =
    '<div id="cafe-nav-scroll">' +
    '<button type="button" data-act="thread" data-id="old" aria-current="page">Old conversation</button>' +
    '<button type="button" data-act="thread" data-id="heavy">Heavy conversation</button>' +
    '</div><button type="button" data-act="rename" data-entity="title">Old conversation</button>';
  const oldRow = document.querySelector<HTMLElement>('[data-act="thread"][data-id="old"]')!;
  const heavyRow = document.querySelector<HTMLElement>('[data-act="thread"][data-id="heavy"]')!;
  const title = document.querySelector<HTMLElement>('[data-act="rename"][data-entity="title"]')!;
  const sidebar = {
    threadId: 'old',
    threads: [
      { id: 'old', title: 'Old conversation', participants: ['codex'] },
      { id: 'heavy', title: 'Heavy conversation', participants: ['codex', 'claude'] },
    ],
    executions: [],
  };
  const frames: Array<() => void> = [];
  const chatAction = vi.fn(action);
  const build = loadThreadSwitch();
  const { A, chatThreadHeader } = build(
    {},
    { route: 'chat', thread: 'old' },
    () => sidebar,
    { threadId: 'old' },
    chatAction,
    document,
    (cb: () => void) => frames.push(cb),
    null,
    () => {},
    { pathname: '/thread/old' },
    { now: () => 0 },
  );
  return { A, chatThreadHeader, sidebar, oldRow, heavyRow, title, frames, chatAction };
}

it('shows the selected conversation and its title before the heavy thread read starts', async () => {
  let resolve: (value: boolean) => void = () => {};
  const pending = new Promise<boolean>((done) => {
    resolve = done;
  });
  const h = harness(() => pending);

  const switched = h.A.thread({ id: 'heavy' }, h.heavyRow);

  // Synchronous shell: the selected row and header title, all before the host read is even requested.
  expect(h.sidebar.threadId).toBe('heavy');
  expect(h.heavyRow.getAttribute('aria-current')).toBe('page');
  expect(h.oldRow.getAttribute('aria-current')).toBeNull();
  expect(h.title.textContent).toBe('Heavy conversation');
  expect(h.chatThreadHeader({ id: 'old', title: 'Old conversation', navHidden: false })).toMatchObject({
    id: 'heavy',
    title: 'Heavy conversation',
    people: ['codex', 'claude'],
    peopleCount: 2,
  });
  // The old conversation is still the one on screen; no full render and no loading state is entered yet.
  expect(h.chatAction).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(h.frames).toHaveLength(0);
  expect(h.chatAction).toHaveBeenCalledWith('thread', { id: 'heavy' });
  // The fetch is still pending: the shell stays on the selected conversation instead of a skeleton.
  expect(h.sidebar.threadId).toBe('heavy');
  expect(h.heavyRow.getAttribute('aria-current')).toBe('page');
  expect(h.title.textContent).toBe('Heavy conversation');
  resolve(true);
  await expect(switched).resolves.toBe(true);
  expect(h.sidebar.threadId).toBe('heavy');
});

it('puts the previous selection and title back when the host refuses the switch', async () => {
  const h = harness(async () => false);
  const switched = h.A.thread({ id: 'heavy' }, h.heavyRow);
  expect(h.heavyRow.getAttribute('aria-current')).toBe('page');
  expect(h.frames).toHaveLength(0);
  await expect(switched).resolves.toBe(false);
  expect(h.sidebar.threadId).toBe('old');
  expect(h.oldRow.getAttribute('aria-current')).toBe('page');
  expect(h.heavyRow.getAttribute('aria-current')).toBeNull();
  expect(h.title.textContent).toBe('Old conversation');
});

it('keeps the latest route and selection when an earlier click on the same thread is refused late', async () => {
  window.history.replaceState({}, '', '/thread/old');
  let refuse: (value: boolean) => void = () => {};
  const first = new Promise<boolean>((resolve) => {
    refuse = resolve;
  });
  const h = harness(async (_, args) => {
    pushThreadRouteWithHistory(args.id, window);
    return true;
  });
  h.chatAction.mockImplementationOnce(() => first);
  const earlier = h.A.thread({ id: 'heavy' }, h.heavyRow);
  const back = h.A.thread({ id: 'old' }, h.oldRow);
  const latest = h.A.thread({ id: 'heavy' }, h.heavyRow);
  await Promise.resolve();
  expect(h.chatAction.mock.calls.map(([, args]) => args.id)).toEqual(['heavy', 'old', 'heavy']);
  await Promise.all([back, latest]);
  expect(window.location.pathname).toBe('/thread/heavy');
  refuse(false);
  await expect(earlier).resolves.toBe(false);
  expect(h.sidebar.threadId).toBe('heavy');
  expect(h.heavyRow.getAttribute('aria-current')).toBe('page');
  expect(h.title.textContent).toBe('Heavy conversation');
});
