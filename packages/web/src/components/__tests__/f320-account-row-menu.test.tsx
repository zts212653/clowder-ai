import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountDirectoryRow } from '../accounts/AccountDirectoryRow';
import type { ProfileItem } from '../hub-accounts.types';
import { writeShellLanguage } from '../shell/shell-language';

const request = vi.hoisted(() => vi.fn());
vi.mock('../codex-accounts/account-request', () => ({ accountRequest: request }));
vi.mock('../useConfirm', () => ({ useConfirm: () => async () => true }));

const managed = (id: string, name: string): ProfileItem => ({
  id,
  name,
  displayName: name,
  authType: 'oauth',
  kind: 'oauth',
  builtin: false,
  mode: 'subscription',
  clientId: 'openai',
  hasApiKey: false,
  createdAt: '',
  updatedAt: '',
  codex: {
    kind: 'managed',
    layoutVersion: 1,
    prepared: true,
    credentialHome: `/fixture/${id}`,
    stateRoot: '/fixture/shared',
    sqliteHome: '/fixture/shared',
    status: 'ready',
    identity: { userId: `u-${id}`, workspaceId: 'w', email: `${id}@example.test` },
  },
});
const accounts = [managed('first', '主号'), managed('second', '备用'), managed('third', '公司')];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  writeShellLanguage('zh');
  request.mockReset();
  request.mockResolvedValue({});
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <div role="tabpanel" id="settings-tabpanel" tabIndex={-1}>
        <input aria-label="外面的输入框" />
        <div className="account-directory">
          <table>
            <tbody>
              {accounts.map((account) => (
                <AccountDirectoryRow
                  key={account.id}
                  account={account}
                  accounts={accounts}
                  members={[]}
                  used={false}
                  chosen={false}
                  provider="Codex"
                  refresh={() => new Promise(() => {})}
                  update={() => {}}
                  onSwitch={() => {}}
                  onEdit={() => {}}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const summaries = () => [...host.querySelectorAll<HTMLElement>('details.account-menu > summary')];
const openMenus = () => [...host.querySelectorAll<HTMLDetailsElement>('details.account-menu[open]')];
// `toggle` is dispatched as a queued task after `open` changes, so let it run before judging.
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
async function openMenu(index: number) {
  await act(async () => {
    summaries()[index].dispatchEvent(new Event('pointerdown', { bubbles: true }));
    summaries()[index].click();
  });
  await settle();
}
const item = (menu: HTMLElement, label: string) =>
  [...menu.querySelectorAll('button')].find((button) => button.textContent === label)!;

it('keeps at most one row menu open: opening another row closes the previous one', async () => {
  await openMenu(0);
  expect(openMenus()).toHaveLength(1);
  await openMenu(1);
  await openMenu(2);
  const open = openMenus();
  expect(open).toHaveLength(1);
  expect(open[0].contains(summaries()[2])).toBe(true);
});

it('closes when the pointer goes down outside the menu, but not when it goes down inside it', async () => {
  await openMenu(0);
  await act(async () => item(openMenus()[0], '改备注').dispatchEvent(new Event('pointerdown', { bubbles: true })));
  expect(openMenus()).toHaveLength(1);
  await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
  await settle();
  expect(openMenus()).toHaveLength(0);
});

it('closes on Escape and hands focus back to its own trigger', async () => {
  await openMenu(1);
  const [menu] = openMenus();
  item(menu, '改备注').focus();
  await act(async () => {
    item(menu, '改备注').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(document.activeElement).toBe(summaries()[1]);
});

it('keyboard only: moving focus to another row trigger (or anywhere outside) closes the previous menu', async () => {
  await openMenu(0);
  await act(async () => summaries()[1].focus());
  await openMenu(1);
  expect(openMenus()).toHaveLength(1);
  expect(openMenus()[0].contains(summaries()[1])).toBe(true);
  await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="外面的输入框"]')!.focus());
  await settle();
  expect(openMenus()).toHaveLength(0);
});

it('keeps the top-layer popover state in step with the menu: shown while open, hidden once it closes', async () => {
  // jsdom has no Popover API; the browser keeps a popover "showing" until it is explicitly hidden, even when
  // its <details> is closed, and a later showPopover() on one still showing may throw in some engines.
  const showing = new WeakSet<HTMLElement>();
  const show = vi.fn(function (this: HTMLElement) {
    showing.add(this);
  });
  const hide = vi.fn(function (this: HTMLElement) {
    showing.delete(this);
  });
  Object.assign(HTMLElement.prototype, { showPopover: show, hidePopover: hide });
  try {
    const panel = (index: number) => summaries()[index].parentElement!.querySelector<HTMLElement>(':scope > div')!;
    await openMenu(0);
    expect(showing.has(panel(0))).toBe(true);
    await openMenu(1);
    expect(showing.has(panel(1))).toBe(true);
    expect(showing.has(panel(0))).toBe(false);
    await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    await settle();
    expect(showing.has(panel(1))).toBe(false);
  } finally {
    delete (HTMLElement.prototype as Partial<HTMLElement>).showPopover;
    delete (HTMLElement.prototype as Partial<HTMLElement>).hidePopover;
  }
});

it('closes after picking an item and still performs that item’s action', async () => {
  await openMenu(0);
  await act(async () => item(openMenus()[0], '改备注').click());
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(host.querySelector('.account-details form input')).not.toBeNull();

  await openMenu(1);
  await act(async () => item(openMenus()[0], '删除登记').click());
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(request).toHaveBeenCalledWith('/api/accounts/second', {}, 'DELETE');
});

it('returns focus to the row trigger when clicking blank space inside the settings tabpanel or another row cell', async () => {
  await openMenu(0);
  item(openMenus()[0], '改备注').focus();
  const tabpanel = host.querySelector<HTMLElement>('#settings-tabpanel')!;
  const directory = host.querySelector<HTMLElement>('.account-directory')!;
  await act(async () => {
    directory.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    tabpanel.focus();
  });
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(document.activeElement).toBe(summaries()[0]);

  await openMenu(0);
  item(openMenus()[0], '改备注').focus();
  const secondRow = host.querySelector<HTMLElement>('tr[data-account-id="second"]')!;
  const secondProviderCell = secondRow.querySelector<HTMLElement>('td.account-provider')!;
  await act(async () => {
    secondProviderCell.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    secondRow.focus();
  });
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(document.activeElement).toBe(summaries()[0]);

  await openMenu(0);
  item(openMenus()[0], '改备注').focus();
  const outsideInput = host.querySelector<HTMLInputElement>('input[aria-label="外面的输入框"]')!;
  await act(async () => {
    outsideInput.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    outsideInput.focus();
  });
  await settle();
  expect(openMenus()).toHaveLength(0);
  expect(document.activeElement).toBe(outsideInput);
});
