import type { SelfEffortMemberStatus } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { MemberSelfEffort } from '../settings/members/MemberSelfEffort';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

const LABEL = '允许猫自己设下一轮思考档位';
const ENDPOINT = '/api/cats/opus55/self-effort';

function status(enabled: boolean, supported = true): SelfEffortMemberStatus {
  return { catId: 'opus55', supported, enabled };
}
function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), init);
}

describe('F262 MemberSelfEffort', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.mocked(apiFetch).mockReset();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  async function mount(catId = 'opus55') {
    await act(async () => root.render(<MemberSelfEffort catId={catId} />));
    await flush();
  }
  const toggle = () => container.querySelector<HTMLButtonElement>(`[role=switch][aria-label="${LABEL}"]`);
  const puts = () => vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'PUT');

  it('shows the plain-Chinese title, helper line and a switch that reflects enabled', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(json(status(true)));
    await mount();

    expect(apiFetch).toHaveBeenCalledWith(ENDPOINT);
    expect(container.textContent).toContain(LABEL);
    expect(container.textContent).toContain('更改立即生效。试用中，只对 Sonnet 5.5 / Opus 5.5 开放。');
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    expect(toggle()?.disabled).toBe(false);
  });

  it('reflects a disabled status as unchecked', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(json(status(false)));
    await mount();

    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
  });

  it('keeps the switch disabled and says it is loading until the status arrives', async () => {
    vi.mocked(apiFetch).mockReturnValueOnce(new Promise<Response>(() => {}));
    await mount();

    expect(toggle()?.disabled).toBe(true);
    expect(container.textContent).toContain('正在读取设置…');
  });

  it('explains the ability in a HelpTip using plain Chinese', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(json(status(true)));
    await mount();

    const help = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(help).not.toBeNull();
    await act(async () => help?.click());
    const text = document.body.querySelector('[role=dialog]')?.textContent ?? '';
    expect(text).toContain('最高到 xhigh');
    expect(text).toContain('一次性');
    expect(text).toContain('以你为准');
    expect(text).toContain('不会让缓存作废');
    expect(text).toContain('已设未用的会被丢弃');
  });

  it('sends PUT {enabled: !current} and shows the confirmed value', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(true)))
      .mockResolvedValueOnce(json(status(false)));
    await mount();
    await act(async () => toggle()?.click());

    expect(puts()).toHaveLength(1);
    const [path, init] = puts()[0];
    expect(path).toBe(ENDPOINT);
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
    expect(toggle()?.disabled).toBe(false);
  });

  it('turns an off switch on with {enabled: true}', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(false)))
      .mockResolvedValueOnce(json(status(true)));
    await mount();
    await act(async () => toggle()?.click());

    expect(JSON.parse(String(puts()[0][1]?.body))).toEqual({ enabled: true });
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  });

  it('renders nothing when the member model is not on the trial list', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(json(status(false, false)));
    await mount();

    expect(container.innerHTML).toBe('');
    expect(toggle()).toBeNull();
  });

  it('shows the error and does not flip the switch when saving fails', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(true)))
      .mockResolvedValueOnce(json({ error: 'nope' }, { status: 500 }));
    await mount();
    await act(async () => toggle()?.click());

    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    expect(toggle()?.disabled).toBe(false);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('保存结果未确认，请重新读取设置。');
  });

  it('shows the error and does not flip the switch when the network fails mid-save', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(false)))
      .mockRejectedValueOnce(new Error('offline'));
    await mount();
    await act(async () => toggle()?.click());

    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('保存结果未确认');
  });

  it('shows a load error with a retry that reads the status again', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json({}, { status: 500 }))
      .mockResolvedValueOnce(json(status(true)));
    await mount();

    expect(container.querySelector('[role=alert]')?.textContent).toContain('读取设置失败');
    expect(toggle()?.disabled).toBe(true);
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === '重试');
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await flush();

    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  });

  it('ignores a slower background read that started before a save and lands after it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let finishPoll: (response: Response) => void = () => {};
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(false)))
      .mockReturnValueOnce(new Promise<Response>((resolve) => (finishPoll = resolve)))
      .mockResolvedValueOnce(json(status(true)));
    await mount();
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await act(async () => toggle()?.click());
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');

    await act(async () => finishPoll(json(status(false))));
    await flush();

    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  });

  it('reads the status of the newly selected member when catId changes', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(json(status(true)))
      .mockResolvedValueOnce(json({ catId: 'sonnet', supported: true, enabled: false }));
    await mount('opus55');
    await mount('sonnet');

    expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual([
      '/api/cats/opus55/self-effort',
      '/api/cats/sonnet/self-effort',
    ]);
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
  });
});
