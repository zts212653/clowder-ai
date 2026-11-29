import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountSwitchConfirm } from '../accounts/AccountSwitchConfirm';
import { accountRequest } from '../codex-accounts/account-request';
import type { ProfileItem } from '../hub-accounts.types';

vi.mock('../codex-accounts/account-request', () => ({ accountRequest: vi.fn() }));
const account: ProfileItem = {
  id: 'claude',
  name: 'Claude',
  displayName: '官方订阅',
  clientId: 'anthropic',
  authType: 'oauth',
  kind: 'builtin',
  builtin: true,
  hasApiKey: false,
  mode: 'subscription',
  createdAt: '',
  updatedAt: '',
};
const blocked = {
  catId: 'gateway',
  name: '专属网关猫',
  previousAccountRef: 'gateway',
  canSwitch: false,
  reason: 'claude_gateway_kept_separate',
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(accountRequest).mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('All includes compatible overrides while explaining why gateway members stay on their original source', async () => {
  const changed = vi.fn();
  vi.mocked(accountRequest).mockImplementation(async (url, body) => {
    if (url.endsWith('/commit')) return { selection: { state: 'selected', accountRef: 'claude', members: [] } };
    const all = (body as { includeOverrides?: boolean }).includeOverrides;
    return {
      previewToken: all ? 'all' : 'default',
      accountRef: 'claude',
      targets: [{ catId: 'official', name: '官方猫' }, ...(all ? [{ catId: 'compatible', name: '可切换猫' }] : [])],
      exceptions: [...(all ? [] : [{ catId: 'compatible', name: '可切换猫', previousAccountRef: 'other' }]), blocked],
    };
  });
  await act(async () => root.render(<AccountSwitchConfirm account={account} onClose={vi.fn()} onChanged={changed} />));
  expect(host.textContent).toContain('第三方网关');
  const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox).not.toBeNull();
  if (!checkbox) throw new Error('Missing All checkbox');
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  expect(host.textContent).toContain('专属网关猫');
  expect(host.textContent).toContain('第三方网关');
  const confirm = [...host.querySelectorAll('button')].find((b) => b.textContent === '确认换号');
  if (!confirm) throw new Error('Missing confirmation button');
  await act(async () => confirm.click());
  expect(vi.mocked(accountRequest).mock.calls.at(-1)?.[1]).toMatchObject({
    includeOverrides: true,
    previewToken: 'all',
  });
  expect(changed).toHaveBeenCalledOnce();
});

it('hard incompatibility alone does not offer an All checkbox that cannot include those members', async () => {
  vi.mocked(accountRequest).mockResolvedValue({
    previewToken: 'default',
    accountRef: 'claude',
    targets: [],
    exceptions: [blocked],
  });
  await act(async () => root.render(<AccountSwitchConfirm account={account} onClose={vi.fn()} onChanged={vi.fn()} />));
  expect(host.textContent).toContain('专属网关猫');
  expect(host.textContent).toContain('第三方网关');
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
});
