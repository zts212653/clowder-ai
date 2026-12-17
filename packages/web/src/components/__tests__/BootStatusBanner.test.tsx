import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootStatusBanner } from '../BootStatusBanner';

let fetchMock: ReturnType<typeof vi.fn>;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function jsonResponse(payload: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: vi.fn(async () => payload),
  } as unknown as Response;
}

function mountBanner() {
  container = document.createElement('div');
  document.body.appendChild(container);
  const mountedRoot = createRoot(container);
  root = mountedRoot;
  act(() => {
    mountedRoot.render(<BootStatusBanner />);
  });
  return container;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function banner(): HTMLElement | null {
  return container?.querySelector<HTMLElement>('[data-testid="boot-status-banner"]') ?? null;
}

function bannerButton(): HTMLButtonElement {
  const button = banner()?.querySelector<HTMLButtonElement>('button');
  if (!button) throw new Error('boot status banner toggle button is missing');
  return button;
}

function details(): HTMLElement | null {
  const id = bannerButton().getAttribute('aria-controls');
  return id ? document.getElementById(id) : null;
}

function toggle(): void {
  const button = bannerButton();
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('BootStatusBanner', () => {
  it('renders nothing while loading and when normal mode has no degraded subsystems', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        mode: 'normal',
        generatedAt: 1760000000000,
        degradedCount: 0,
        subsystems: [{ id: 'plugin-host', tier: 2, status: 'ok', updatedAt: 1760000000000 }],
      }),
    );

    mountBanner();
    expect(container?.innerHTML).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/boot/status');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.method).toBe('GET');
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    await settle();
    expect(banner()).toBeNull();
    expect(container?.innerHTML).toBe('');
  });

  it('shows the safe mode message and expands subsystem state on demand', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        mode: 'safe',
        generatedAt: 1760000000000,
        degradedCount: 1,
        subsystems: [
          { id: 'http-listener', tier: 0, status: 'ok', updatedAt: 1760000000000 },
          {
            id: 'history-recovery',
            tier: 1,
            status: 'degraded',
            updatedAt: 1760000000000,
            errorCode: 'RECOVERY_TIMEOUT',
            message: '启动恢复在超时时间内未完成',
            recoveryHint: '稍后重新启动以重试恢复',
          },
          {
            id: 'plugin-host',
            tier: 2,
            status: 'skipped',
            updatedAt: 1760000000000,
            message: '启动时已跳过插件宿主',
            recoveryHint: '重新以正常模式启动后可恢复',
          },
          { id: 'mystery-service', tier: 9, status: 'skipped', updatedAt: 1760000000000 },
        ],
      }),
    );

    mountBanner();
    await settle();

    const section = banner();
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('当前以安全模式运行：已跳过插件与启动恢复，历史数据未改动');

    const button = bannerButton();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    const detailsId = button.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    expect(details()?.hidden).toBe(true);
    expect(button.textContent).toContain('查看子系统状态');

    toggle();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.textContent).toContain('收起子系统状态');
    expect(details()?.hidden).toBe(false);

    const text = details()?.textContent ?? '';
    expect(text).toContain('HTTP 监听');
    expect(text).toContain('历史运行恢复');
    expect(text).toContain('插件系统');
    expect(text).toContain('mystery-service');
    expect(text).toContain('Tier 0 · 内核');
    expect(text).toContain('Tier 1 · 核心恢复与诊断');
    expect(text).toContain('Tier 2 · 可选外围');
    expect(text).toContain('Tier 9');
    expect(text).toContain('正常');
    expect(text).toContain('降级');
    expect(text).toContain('已跳过');
    expect(text).toContain('错误码：RECOVERY_TIMEOUT');
    expect(text).toContain('启动恢复在超时时间内未完成');
    expect(text).toContain('稍后重新启动以重试恢复');
    expect(text).toContain('启动时已跳过插件宿主');
    expect(text).toContain('重新以正常模式启动后可恢复');

    toggle();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(details()?.hidden).toBe(true);
  });

  it('summarizes degraded subsystems in normal mode and reveals reasons and recovery hints when expanded', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        mode: 'normal',
        generatedAt: 1760000000000,
        degradedCount: 4,
        subsystems: [
          {
            id: 'plugin-host',
            tier: 2,
            status: 'degraded',
            updatedAt: 1760000000000,
            errorCode: 'PLUGIN_HOST_FAILED',
            message: '插件清单读取失败',
            recoveryHint: '检查插件目录权限后重启',
            affectedPath: '/api/plugins',
          },
          { id: 'accounts', tier: 2, status: 'ok', updatedAt: 1760000000000 },
          {
            id: 'scheduler',
            tier: 2,
            status: 'degraded',
            updatedAt: 1760000000000,
            message: '定时任务未启动',
            recoveryHint: '检查调度器配置',
          },
          {
            id: 'mystery-widget',
            tier: 1,
            status: 'degraded',
            updatedAt: 1760000000000,
            message: '诊断探针不可用',
            recoveryHint: '稍后重试',
          },
          {
            id: 'health-routes',
            tier: 0,
            status: 'degraded',
            updatedAt: 1760000000000,
            message: '健康检查路由注册失败',
            recoveryHint: '查看启动日志',
          },
        ],
      }),
    );

    mountBanner();
    await settle();

    const section = banner();
    expect(section).not.toBeNull();
    const summary = section?.querySelector('output')?.textContent ?? '';
    expect(summary).toContain('部分功能已降级');
    expect(summary).toContain('插件系统');
    expect(summary).toContain('后台调度');
    expect(summary).toContain('健康检查接口');
    expect(summary).toContain('mystery-widget');
    expect(summary).not.toContain('账号配置');

    const button = bannerButton();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(details()?.hidden).toBe(true);
    expect(button.textContent).toContain('查看降级详情');

    toggle();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(details()?.hidden).toBe(false);
    const text = details()?.textContent ?? '';
    expect(text).toContain('插件系统');
    expect(text).toContain('后台调度');
    expect(text).toContain('健康检查接口');
    expect(text).toContain('mystery-widget');
    expect(text).toContain('Tier 0 · 内核');
    expect(text).toContain('Tier 1 · 核心恢复与诊断');
    expect(text).toContain('Tier 2 · 可选外围');
    expect(text).toContain('降级');
    expect(text).toContain('错误码：PLUGIN_HOST_FAILED');
    expect(text).toContain('插件清单读取失败');
    expect(text).toContain('检查插件目录权限后重启');
    expect(text).toContain('/api/plugins');
    expect(text).toContain('定时任务未启动');
    expect(text).toContain('检查调度器配置');
    expect(text).toContain('诊断探针不可用');
    expect(text).toContain('稍后重试');
    expect(text).toContain('健康检查路由注册失败');
    expect(text).toContain('查看启动日志');
    expect(text).not.toContain('账号配置');
  });

  it('still reports a degraded count when no subsystem entry is marked degraded', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        mode: 'normal',
        generatedAt: 1760000000000,
        degradedCount: 2,
        subsystems: [{ id: 'accounts', tier: 2, status: 'ok', updatedAt: 1760000000000 }],
      }),
    );

    mountBanner();
    await settle();

    const summary = banner()?.querySelector('output')?.textContent ?? '';
    expect(summary).toContain('2 项子系统降级');
    expect(summary).toContain('后端未返回具体子系统信息');

    toggle();
    expect(details()?.textContent).toContain('后端未返回具体降级子系统信息');
  });

  it.each([
    ['the request rejects', () => fetchMock.mockRejectedValue(new Error('network down'))],
    [
      'the response is not ok',
      () =>
        fetchMock.mockResolvedValue(
          jsonResponse({ mode: 'safe', degradedCount: 0, subsystems: [] }, { ok: false, status: 503 }),
        ),
    ],
    [
      'the response body is invalid JSON',
      () =>
        fetchMock.mockResolvedValue({
          ok: true,
          status: 200,
          json: vi.fn(async () => {
            throw new SyntaxError('Unexpected token');
          }),
        } as unknown as Response),
    ],
    [
      'the payload has an unknown mode',
      () => fetchMock.mockResolvedValue(jsonResponse({ mode: 'booting', subsystems: [] })),
    ],
  ])('stays silent and renders nothing when %s', async (_name, arrange) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange();

    mountBanner();
    await settle();

    expect(banner()).toBeNull();
    expect(container?.innerHTML).toBe('');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('aborts the single in-flight request on unmount', () => {
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((...args: unknown[]) => {
      signal = (args[1] as RequestInit | undefined)?.signal ?? null;
      return new Promise<Response>(() => {});
    });

    mountBanner();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    act(() => {
      root?.unmount();
    });
    root = null;
    expect(signal?.aborted).toBe(true);
  });

  it('mounts above the PDL app container as a sibling rather than inside #app', () => {
    const source = readFileSync('src/pdl/PdlAppHost.tsx', 'utf8');
    expect(source).toContain("import { BootStatusBanner } from '@/components/BootStatusBanner';");
    const bannerAt = source.indexOf('<BootStatusBanner />');
    const appAt = source.indexOf('<div id="app"');
    expect(bannerAt).toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(bannerAt);
  });
});
