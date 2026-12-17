import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import WorkspaceHtmlPage from '@/app/workspace-html/page';
import { writeShellLanguage } from '@/components/shell/shell-language';
import { apiFetch } from '@/utils/api-client';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn(), API_URL: '' }));
vi.mock('@/components/SessionBootstrap', () => ({ SessionBootstrap: () => null }));
let container: HTMLDivElement;
let root: Root;
const render = () =>
  act(async () =>
    root.render(
      await WorkspaceHtmlPage({
        searchParams: Promise.resolve({ worktreeId: 'tree', path: 'docs/Test %20.htm' }),
      }),
    ),
  );
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  writeShellLanguage('en');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('renders an opaque sandbox with a revocable same-directory base', async () => {
  const assetPath = '/api/workspace/html-preview/grant/';
  const body = '<link rel="stylesheet" href="site.css"><img src="diagram.png"><script src="site.js"></script>';
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ content: body }))
    .mockResolvedValueOnce(Response.json({ id: 'grant', assetPath }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await render();
  const iframe = container.querySelector('iframe');
  expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(iframe?.srcdoc).toContain("connect-src 'none'");
  expect(iframe?.srcdoc).toContain(new URL(assetPath, location.origin).href);
  expect(iframe?.srcdoc).toContain(body);
  expect(apiFetch).toHaveBeenCalledTimes(2);
  expect(vi.mocked(apiFetch).mock.calls[0][0]).toBe('/api/workspace/file?worktreeId=tree&path=docs%2FTest+%2520.htm');
  await act(async () => root.render(null));
  expect(apiFetch).toHaveBeenLastCalledWith('/api/workspace/html-preview/grant', { method: 'DELETE' });
});

test.each([
  [403, 'You do not have permission to read this file.'],
  [404, 'The file does not exist.'],
])('reports source status %s inside the original surface without sending a native action', async (status, expected) => {
  vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status }));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(expected);
  expect(container.querySelector('iframe')).toBeNull();
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

test('retries a temporary preview failure for the original file without launching an app', async () => {
  const assetPath = '/api/workspace/html-preview/grant/';
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ local: false }))
    .mockResolvedValueOnce(Response.json({ content: '<h1>Recovered</h1>' }))
    .mockResolvedValueOnce(Response.json({ id: 'grant', assetPath }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await render();
  const retry = Array.from(container.querySelectorAll('button')).find((entry) => entry.textContent === 'Retry preview');
  expect(retry).toBeDefined();
  await act(async () => retry?.click());
  expect(container.querySelector('iframe')?.srcdoc).toContain('<h1>Recovered</h1>');
  expect(vi.mocked(apiFetch).mock.calls[2][0]).toBe('/api/workspace/file?worktreeId=tree&path=docs%2FTest+%2520.htm');
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/actions/open'))).toBe(false);
});

test.each([
  [{ local: true, canOpen: true, defaultApplication: 'Browser' }, 'Open with default application · Browser', 'open'],
  [{ local: true, canOpenWith: true, noDefaultApplication: true }, 'Choose an application…', 'open-with'],
  [{ local: false, canOpen: false }, undefined, undefined],
] as const)('offers the authorized native fallback only after HTML preview fails (%j)', async (info, label, action) => {
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(Response.json({ content: '<h1>Original</h1>' }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ path: 'C:\\project\\docs\\Test %20.htm', ...info }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Preview unavailable.');
  const button = Array.from(container.querySelectorAll('button')).find((entry) => entry.textContent === label);
  expect(!!button).toBe(!!action);
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).includes('/actions/open'))).toBe(false);
  if (button) {
    await act(async () => button.click());
    expect(vi.mocked(apiFetch).mock.lastCall?.slice(0, 2)).toEqual([
      `/api/workspace/file/actions/${action}?worktreeId=tree&path=docs%2FTest+%2520.htm`,
      expect.objectContaining({ method: 'POST' }),
    ]);
  }
});
