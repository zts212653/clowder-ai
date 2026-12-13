import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopUpdateStatus } from '../DesktopUpdateStatus';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});
function render(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

it('renders a ready status as one clickable line, a single progress bar and no duplicated restart label', () => {
  const action = vi.fn();
  const host = render(
    <DesktopUpdateStatus
      status={{ text: 'v0.12.0 已就绪 · 立即重启更新', action: 'restart', progress: 1 }}
      notice={null}
      onAction={action}
    />,
  );

  const status = host.querySelector('[data-desktop-update-status]');
  expect(status).not.toBeNull();
  // One pill, one line: the progress track is positioned inside the pill instead of becoming a row.
  expect(status?.children).toHaveLength(1);
  const pill = status?.firstElementChild as HTMLElement;
  expect(pill.style.position).toBe('relative');

  const buttons = status?.querySelectorAll('button') ?? [];
  expect(buttons).toHaveLength(1);
  const button = buttons[0] as HTMLButtonElement;
  expect(button.dataset.desktopUpdateAction).toBe('restart');
  expect(button.textContent).toBe('v0.12.0 已就绪 · 立即重启更新');
  // The status text is the clickable text: no second "立即重启更新" button is appended.
  expect(status?.textContent?.split('立即重启更新')).toHaveLength(2);

  const progress = status?.querySelector<HTMLElement>('[data-desktop-update-progress]');
  expect(progress).not.toBeNull();
  expect(progress?.getAttribute('role')).toBe('progressbar');
  expect(progress?.getAttribute('aria-valuenow')).toBe('100');
  expect(progress?.parentElement).toBe(pill);

  act(() => {
    button.click();
  });
  expect(action).toHaveBeenCalledOnce();
  expect(action).toHaveBeenCalledWith('restart');
});

it('renders a retry with the status text as the retry target plus the open-folder fallback', () => {
  const action = vi.fn();
  const host = render(
    <DesktopUpdateStatus status={{ text: '更新未完成 · 重试', action: 'retry' }} notice={null} onAction={action} />,
  );
  const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')];
  expect(buttons.map((button) => button.dataset.desktopUpdateAction)).toEqual(['retry', 'open-folder']);
  expect(buttons[0]?.textContent).toBe('更新未完成 · 重试');
  act(() => {
    buttons[1]?.click();
  });
  expect(action).toHaveBeenCalledWith('open-folder');
});

it('shows the resume notice only when no plugin status owns the line', () => {
  const host = render(
    <DesktopUpdateStatus status={null} notice="已更新至 v0.12.0，会话已自动续接" onAction={() => {}} />,
  );
  expect(host.querySelector('[data-desktop-update-text]')?.textContent).toBe('已更新至 v0.12.0，会话已自动续接');
  expect(host.querySelector('button')).toBeNull();
});

it('keeps the plugin status instead of stacking the resume notice on a second line', () => {
  const host = render(
    <DesktopUpdateStatus
      status={{ text: '正在更新 v0.12.0 · 10%' }}
      notice="已更新至 v0.12.0，会话已自动续接"
      onAction={() => {}}
    />,
  );
  expect(host.textContent).toContain('正在更新 v0.12.0 · 10%');
  expect(host.textContent).not.toContain('会话已自动续接');
});
