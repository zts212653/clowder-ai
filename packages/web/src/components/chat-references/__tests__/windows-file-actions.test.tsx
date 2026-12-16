import type { ChatFileReference } from '@cat-cafe/shared';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeShellLanguage } from '@/components/shell/shell-language';
import { FileActions } from '../../content-review/FileActions';
import { ChatFileReferenceView } from '../ChatFileReferenceView';

const transport = vi.hoisted(() => ({ fetch: vi.fn(), copy: vi.fn() }));
vi.mock('@/utils/api-client', () => ({ API_URL: 'http://file.test', apiFetch: transport.fetch }));
let host: HTMLDivElement, root: Root;
const source = { kind: 'workspace' as const, worktreeId: 'tree', path: 'docs/report.md' };
const windowsPath = 'C:\\demo\\project with spaces\\docs\\report.md';
function Reference({ absolutePath, layout = 'inline' }: { absolutePath: string; layout?: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const target: ChatFileReference = {
    ...source,
    kind: 'file',
    entryType: 'file',
    absolutePath,
    line: null,
    mime: 'text/markdown',
    size: 42,
    modifiedAt: '2026-11-03T00:00:00Z',
  };
  return (
    <ChatFileReferenceView target={target} layout={layout} anchor={anchor} onOpen={() => {}} error="" lightbox={null} />
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  writeShellLanguage('en');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: transport.copy } });
  transport.fetch.mockImplementation(async () =>
    Response.json({ local: true, path: windowsPath, canOpen: false, canReveal: false }),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  windowsPath,
  'D:/project/docs/report.md',
  '/home/user/docs/report.md',
  '\\\\server\\share\\docs\\report.md',
])('shows the filename in the chat link and menu while copying the original path: %s', async (absolutePath) => {
  transport.fetch.mockImplementation(async () =>
    Response.json({ local: true, path: absolutePath, canOpen: false, canReveal: false }),
  );
  await act(async () => root.render(<Reference absolutePath={absolutePath} />));
  const file = host.querySelector<HTMLElement>('[data-chat-reference-kind="file"]')!;
  expect(file.textContent).toBe('report.md');
  expect(file.title).toBe(absolutePath);
  await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const menu = host.querySelector('[role="menu"]')!;
  expect(menu.querySelector('strong')?.textContent).toBe('report.md');
  expect(menu.textContent).toContain(absolutePath);
  expect(menu.textContent).toContain('Local open and reveal are unavailable');
  expect(menu.textContent).not.toContain('Show in Finder');
  expect(menu.textContent).not.toContain('Open with default application');
  const copy = [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Copy path')!;
  expect(copy.disabled).toBe(false);
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(absolutePath);
});

it('keeps the Windows directory separate from the filename in a file card', async () => {
  await act(async () => root.render(<Reference absolutePath={windowsPath} layout="card" />));
  expect(host.querySelector('[data-chat-file-name]')?.textContent).toBe('report.md');
  expect(host.textContent).toContain('C:\\demo\\project with spaces\\docs\\');
});

it('preserves home metadata filename when the selected version differs from the link label', async () => {
  transport.fetch.mockResolvedValue(
    Response.json({
      local: true,
      path: windowsPath,
      filename: 'published-version.md',
      canOpen: false,
      canReveal: false,
    }),
  );
  await act(async () => root.render(<Reference absolutePath={windowsPath} />));
  const file = host.querySelector<HTMLElement>('[data-chat-reference-kind="file"]')!;
  await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const menu = host.querySelector('[role="menu"]')!;
  expect(menu.querySelector('strong')?.textContent).toBe('published-version.md');
  const copy = [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Copy path')!;
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(windowsPath);
});

it('preserves home unavailable-original reason without advertising native actions', async () => {
  transport.fetch.mockResolvedValue(
    Response.json({ local: false, canOpen: false, canReveal: false, reason: 'native_original_unavailable' }),
  );
  await act(async () => root.render(<Reference absolutePath={windowsPath} />));
  const file = host.querySelector<HTMLElement>('[data-chat-reference-kind="file"]')!;
  await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const menu = host.querySelector('[role="menu"]')!;
  expect(menu.querySelector('[role="status"]')?.textContent).toBe('native_original_unavailable');
  expect(menu.textContent).not.toContain('Show in Finder');
  expect(menu.textContent).not.toContain('Open with default application');
});

it.each([
  ['inline', 'notes\\draft.md'],
  ['card', 'notes\\draft.md'],
  ['card', 'notes\\'],
])('preserves a literal POSIX backslash in the %s name and menu: %s', async (layout, filename) => {
  const absolutePath = `/tmp/docs/${filename}`;
  transport.fetch.mockResolvedValue(Response.json({ local: true, path: absolutePath }));
  await act(async () => root.render(<Reference absolutePath={absolutePath} layout={layout} />));
  const file = host.querySelector<HTMLElement>('[data-chat-reference-kind="file"]')!;
  expect.soft(file.querySelector('[data-chat-file-name], [class*="filename"]')?.textContent).toBe(filename);
  if (layout === 'card') expect.soft(file.querySelector('[class*="directory"]')?.textContent).toBe('/tmp/docs/');
  await act(async () => file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const menu = host.querySelector('[role="menu"]')!;
  expect(menu.querySelector('strong')?.textContent).toBe(filename);
  const copy = [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Copy path')!;
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(absolutePath);
});

const menuTrigger = () => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
const fileMenu = () => host.querySelector<HTMLElement>('[role="menu"]');
const toggleFileMenu = () => act(async () => menuTrigger().click());
async function openFileMenu() {
  if (!fileMenu()) await toggleFileMenu();
  return fileMenu()!;
}
const menuButton = (text: string) =>
  [...(fileMenu()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((node) =>
    node.textContent?.includes(text),
  );

it('never acknowledges an empty location from an owner without a link', async () => {
  await act(async () => root.render(<FileActions source={{ kind: 'owner', key: 'snapshot' }} filename="report.md" />));
  expect(menuTrigger()).toBeNull();
  expect(transport.copy).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('Link copied');
});

it('shows a failed copy when Windows denies the clipboard', async () => {
  transport.copy.mockRejectedValueOnce(new DOMException('Clipboard denied', 'NotAllowedError'));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  await openFileMenu();
  await act(async () => menuButton('Copy path')!.click());
  expect(transport.copy).toHaveBeenCalledWith(windowsPath);
  expect(host.textContent).toContain('Action failed');
  expect(host.textContent).not.toContain('Path copied');
});

it.each(['failure', 'success'])('keeps newer metadata when an older read finishes with %s', async (olderResult) => {
  let finishOlder!: (response: Response) => void;
  let failOlder!: (error: Error) => void;
  transport.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve, reject) => {
        finishOlder = resolve;
        failOlder = reject;
      }),
  );
  transport.fetch.mockResolvedValueOnce(Response.json({ local: true, path: windowsPath, author: 'New snapshot' }));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  // Opening the menu starts the older read; closing and reopening it starts the newer one.
  await toggleFileMenu();
  await toggleFileMenu();
  expect(fileMenu()).toBeNull();
  await toggleFileMenu();
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  const menu = fileMenu()!;
  expect(menu.textContent).toContain('New snapshot');
  await act(async () => {
    if (olderResult === 'failure') failOlder(new Error('late failure'));
    else finishOlder(Response.json({ local: true, path: windowsPath, author: 'Old snapshot' }));
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(menu.textContent).toContain('New snapshot');
  const copy = menuButton('Copy path')!;
  expect(copy.disabled).toBe(false);
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(windowsPath);
});

it('keeps the newer read failure when an older read later succeeds', async () => {
  let finishOlder!: (response: Response) => void;
  transport.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finishOlder = resolve;
      }),
  );
  transport.fetch.mockRejectedValueOnce(new Error('current failure'));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  await toggleFileMenu();
  await toggleFileMenu();
  await toggleFileMenu();
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  const menu = fileMenu()!;
  expect(menu.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => finishOlder(Response.json({ local: true, path: windowsPath })));
  expect(menu.querySelector('[role="alert"]')).not.toBeNull();
  expect(menu.textContent).not.toContain(windowsPath);
  const copy = [...menu.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    /^Copy (path|link)$/.test(node.textContent ?? ''),
  )!;
  expect(copy.disabled).toBe(true);
});

it.each([
  'failure',
  'success',
])('ignores an old file read that finishes with %s after selection changes', async (result) => {
  let finishOlder!: (response: Response) => void;
  let failOlder!: (error: Error) => void;
  transport.fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve, reject) => {
        finishOlder = resolve;
        failOlder = reject;
      }),
  );
  const nextPath = 'C:\\demo\\docs\\next.md';
  transport.fetch.mockResolvedValueOnce(Response.json({ local: true, path: nextPath }));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  await toggleFileMenu();
  await act(async () => root.render(<FileActions source={{ ...source, path: 'docs/next.md' }} filename="next.md" />));
  expect(fileMenu()).toBeNull();
  await toggleFileMenu();
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  await act(async () => {
    if (result === 'failure') failOlder(new Error('old file unavailable'));
    else finishOlder(Response.json({ local: true, path: windowsPath }));
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  const copy = menuButton('Copy path')!;
  expect(copy.disabled).toBe(false);
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(nextPath);
});

it('stops loading after a metadata failure and retries in the same shared menu', async () => {
  transport.fetch.mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  await act(async () => host.querySelector('button')!.click());
  const menu = host.querySelector('[role="menu"]')!;
  expect(menu.textContent).not.toContain('Reading file information');
  expect(menu.querySelector('[role="alert"]')?.textContent).toContain('Could not read file information');
  const retry = [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!;
  expect(retry).toBeDefined();
  await act(async () => retry.click());
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="menu"]')).toBe(menu);
  expect(menu.querySelector('[role="alert"]')).toBeNull();
  expect(menu.textContent).toContain(windowsPath);
  const copy = [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Copy path')!;
  expect(copy.disabled).toBe(false);
  await act(async () => copy.click());
  expect(transport.copy).toHaveBeenCalledWith(windowsPath);
});

it('uses the file owner to choose an app after a default association disappears, without launching automatically', async () => {
  const file = { local: true, path: windowsPath, canOpen: true, canOpenWith: true, canReveal: true };
  transport.fetch.mockResolvedValueOnce(Response.json({ ...file, defaultApplication: 'Editor' }));
  transport.fetch.mockResolvedValueOnce(Response.json({ error: 'default_application_unavailable' }, { status: 422 }));
  // Reopening the menu reads the file again; the owner now reports that Windows has no association.
  transport.fetch.mockResolvedValueOnce(
    Response.json({ ...file, defaultApplication: null, noDefaultApplication: true }),
  );
  transport.fetch.mockResolvedValueOnce(Response.json({ ok: true }));
  const launches = () => transport.fetch.mock.calls.filter(([url]) => String(url).includes('/actions/open'));
  await act(async () => root.render(<FileActions source={source} filename="report.md" />));
  await openFileMenu();
  expect(transport.fetch).toHaveBeenCalledTimes(1);
  await act(async () => menuButton('Open with default application')!.click());
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  expect(launches().map(([url]) => url)).toEqual([
    '/api/workspace/file/actions/open?worktreeId=tree&path=docs%2Freport.md',
  ]);
  expect(host.textContent).toContain('Windows has no default application for this file');
  const menu = await openFileMenu();
  expect(transport.fetch).toHaveBeenCalledTimes(3);
  expect(launches()).toHaveLength(1);
  expect(menu.querySelector('[role="status"]')?.textContent).toBe('Windows has no default application for this file.');
  expect(menuButton('Open with default application')).toBeUndefined();
  await act(async () => menuButton('Choose an application')!.click());
  expect(transport.fetch.mock.calls[3][0]).toBe(
    '/api/workspace/file/actions/open-with?worktreeId=tree&path=docs%2Freport.md',
  );
});

it.each([
  'cancel',
  'fail',
  'switch',
] as const)('handles a Windows chooser result after a long wait (%s)', async (result) => {
  vi.useFakeTimers();
  try {
    const { apiFetch } = await vi.importActual<typeof import('@/utils/api-client')>('@/utils/api-client');
    const info = { local: true, path: windowsPath, canOpen: true, canOpenWith: true, noDefaultApplication: true };
    let finish!: (response: Response) => void;
    const shell = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    // The first chooser waits on Windows; any later one returns at once.
    const shells = [shell];
    const nativeFetch = vi.fn((url: string) =>
      url.includes('/api/session')
        ? Promise.resolve(Response.json({}))
        : (shells.shift() ?? Promise.resolve(Response.json({ ok: true }))),
    );
    vi.stubGlobal('fetch', nativeFetch);
    transport.fetch.mockImplementation((url, init, options) =>
      init?.method === 'POST' ? apiFetch(url, init, options) : Promise.resolve(Response.json(info)),
    );
    const launches = () => nativeFetch.mock.calls.filter(([url]) => url.includes('/actions/open-with?'));
    const chooser = () => menuButton('Choose an application…')!;
    await act(async () => root.render(<FileActions source={source} filename="report.md" />));

    await openFileMenu();
    await act(async () => chooser().click());
    // Starting the chooser closes the menu; reopening it while Windows waits must not start another.
    expect(fileMenu()).toBeNull();
    await openFileMenu();
    expect.soft(chooser().disabled).toBe(true);
    await act(async () => {
      chooser().click();
      await vi.advanceTimersByTimeAsync(40_834);
    });
    expect(launches()).toHaveLength(1);
    expect.soft(chooser().disabled).toBe(true);
    expect(host.textContent).not.toContain('Action failed.');

    if (result === 'switch') {
      const other = { ...source, path: 'docs/other.md' };
      await act(async () => root.render(<FileActions source={other} filename="other.md" />));
    }
    await act(async () =>
      finish(
        result === 'cancel'
          ? Response.json({ ok: true })
          : Response.json({ error: 'file_action_failed' }, { status: 422 }),
      ),
    );
    expect(host.textContent?.includes('Action failed.')).toBe(result === 'fail');
    // Once Windows answers, the chooser can start again for the file now selected.
    await openFileMenu();
    expect(chooser().disabled).toBe(false);
    await act(async () => chooser().click());
    expect(launches()).toHaveLength(2);
    expect(launches()[1][0]).toContain(`path=docs%2F${result === 'switch' ? 'other' : 'report'}.md`);
  } finally {
    vi.useRealTimers();
  }
});
