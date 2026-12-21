import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { PdlStartupFailure, PdlStartupStatus } from '../PdlStartupStatus';

let mountedRoot: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

afterEach(async () => {
  if (mountedRoot) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  container?.remove();
  container = null;
});

function renderNode(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot!.render(node);
  });
  return container;
}

it('renders startup loading and failure overlays with inline fixed centered styles instead of Tailwind classes', () => {
  const loadingHost = renderNode(<PdlStartupStatus />);
  const overlay = loadingHost.querySelector<HTMLElement>('.pdl-startup-status');
  expect(overlay).not.toBeNull();
  expect(overlay?.style.position).toBe('fixed');
  expect(overlay?.style.display).toBe('grid');
  expect(overlay?.style.placeItems).toBe('center');
  expect(overlay?.style.zIndex).toBe('50');
  expect(overlay?.textContent).toContain('正在打开工作区');
  act(() => {
    mountedRoot?.unmount();
  });
  mountedRoot = null;
  container?.remove();
  container = null;

  const failureHost = renderNode(<PdlStartupFailure errorId="err-42" />);
  const main = failureHost.querySelector<HTMLElement>('main.pdl-startup-status');
  expect(main).not.toBeNull();
  expect(main?.style.position).toBe('fixed');
  expect(main?.style.display).toBe('grid');
  expect(main?.style.placeItems).toBe('center');
  expect(main?.querySelector('[role="alert"]')?.textContent).toContain('会话界面加载失败');
  expect(main?.textContent).toContain('错误编号 err-42');

  const hostSource = readFileSync('src/pdl/PdlAppHost.tsx', 'utf8');
  expect(hostSource).toContain('<PdlStartupStatus />');
  expect(hostSource).toContain('<PdlStartupFailure errorId={startupFailureId} />');
  expect(hostSource).not.toContain('bg-cafe-surface');
});
