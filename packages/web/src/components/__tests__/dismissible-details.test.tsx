import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DismissibleDetails } from '../DismissibleDetails';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const details = () => host.querySelector<HTMLDetailsElement>('details')!;
// `toggle` is dispatched as a queued task after `open` changes, so let it run before judging.
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
async function toggle() {
  await act(async () => details().querySelector('summary')!.click());
  await settle();
}
const press = (target: Element, type: string) =>
  act(async () => void target.dispatchEvent(new Event(type, { bubbles: true })));

it('a tool panel (no closeOnSelect) stays open while its buttons are used and closes only on outside pointer', async () => {
  const zoom = vi.fn();
  await act(async () =>
    root.render(
      <DismissibleDetails>
        <summary>more</summary>
        <div>
          <button type="button" onClick={zoom}>
            +
          </button>
          <p>hint</p>
        </div>
      </DismissibleDetails>,
    ),
  );
  await toggle();
  await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
  await act(async () => host.querySelector('p')!.click());
  expect(zoom).toHaveBeenCalledTimes(1);
  expect(details().open).toBe(true);
  await press(document.body, 'pointerdown');
  await settle();
  expect(details().open).toBe(false);
});

it('closeOnSelect closes on a button or link but not on plain text or its own summary', async () => {
  await act(async () =>
    root.render(
      <DismissibleDetails closeOnSelect>
        <summary>more</summary>
        <div>
          <p>note</p>
          <a href="#x">link</a>
        </div>
      </DismissibleDetails>,
    ),
  );
  await toggle();
  await act(async () => host.querySelector('p')!.click());
  expect(details().open).toBe(true);
  await act(async () => host.querySelector('a')!.click());
  expect(details().open).toBe(false);
});

it('works when the <details> appears after the parent first rendered', async () => {
  function Late() {
    const [shown, setShown] = useState(false);
    return (
      <>
        <button type="button" data-testid="show" onClick={() => setShown(true)}>
          show
        </button>
        {shown && (
          <DismissibleDetails>
            <summary>more</summary>
            <div>panel</div>
          </DismissibleDetails>
        )}
      </>
    );
  }
  await act(async () => root.render(<Late />));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="show"]')!.click());
  await toggle();
  expect(details().open).toBe(true);
  await press(host.querySelector('[data-testid="show"]')!, 'pointerdown');
  await settle();
  expect(details().open).toBe(false);
});

it('reacts the moment it is open, without waiting for the asynchronous toggle event', async () => {
  await act(async () =>
    root.render(
      <>
        <DismissibleDetails>
          <summary>more</summary>
          <div>
            <button type="button">item</button>
          </div>
        </DismissibleDetails>
        <p data-testid="outside">outside</p>
      </>,
    ),
  );
  // Open and act within the same task, before `toggle` has been dispatched.
  await act(async () => {
    details().querySelector('summary')!.click();
    details()
      .querySelector('button')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(details().open).toBe(false);
  await settle();

  await act(async () => {
    details().querySelector('summary')!.click();
    host.querySelector('[data-testid="outside"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
  expect(details().open).toBe(false);
});

describe('focus after a pointer lands outside', () => {
  const render = (returnFocusFrom?: string) =>
    act(async () =>
      root.render(
        <div role="tabpanel" id="settings-tabpanel" tabIndex={-1}>
          <input aria-label="outside field" />
          <button type="button" role="tab" tabIndex={-1} data-testid="roving-tab">
            other tab
          </button>
          <div role="option" aria-selected={false} tabIndex={-1} data-testid="aria-option">
            option
          </div>
          <div data-testid="tabbable-widget">widget</div>
          <p data-testid="blank">blank space</p>
          <div data-testid="sibling-row" tabIndex={-1}>
            <span data-testid="sibling-cell">plain text</span>
          </div>
          <DismissibleDetails returnFocusFrom={returnFocusFrom}>
            <summary>more</summary>
            <div>
              <button type="button">item</button>
            </div>
          </DismissibleDetails>
        </div>,
      ),
    );
  const focusedName = () => document.activeElement?.tagName.toLowerCase();
  const menuItem = () => host.querySelector<HTMLButtonElement>('details button')!;

  it('blank space: the focus the menu held goes back to its own trigger', async () => {
    await render();
    await toggle();
    menuItem().focus();
    await act(async () => {
      host.querySelector('[data-testid="blank"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // A real click on non-focusable space clears the focus as its default action.
      (document.activeElement as HTMLElement).blur();
    });
    await settle();
    expect(details().open).toBe(false);
    expect(document.activeElement).toBe(details().querySelector('summary'));
  });

  it('blank space inside a declared passive tabIndex=-1 container (e.g. tabpanel) returns focus to its trigger', async () => {
    await render('#settings-tabpanel[role="tabpanel"], [data-testid="sibling-row"]');
    await toggle();
    menuItem().focus();
    const tabpanel = host.querySelector<HTMLElement>('#settings-tabpanel')!;
    await act(async () => {
      host.querySelector('[data-testid="blank"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // In real browsers, pointerdown on non-interactive space inside a tabindex=-1 container focuses that container.
      tabpanel.focus();
    });
    await settle();
    expect(details().open).toBe(false);
    expect(document.activeElement).toBe(details().querySelector('summary'));
  });

  it('blank space inside a declared sibling passive tabIndex=-1 row returns focus to its trigger', async () => {
    await render('#settings-tabpanel[role="tabpanel"], [data-testid="sibling-row"]');
    await toggle();
    menuItem().focus();
    const siblingRow = host.querySelector<HTMLElement>('[data-testid="sibling-row"]')!;
    await act(async () => {
      host.querySelector('[data-testid="sibling-cell"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      siblingRow.focus();
    });
    await settle();
    expect(details().open).toBe(false);
    expect(document.activeElement).toBe(details().querySelector('summary'));
  });

  it('another focusable control keeps the focus it just took', async () => {
    await render('#settings-tabpanel[role="tabpanel"], [data-testid="sibling-row"]');
    await toggle();
    menuItem().focus();
    await act(async () => {
      host.querySelector('input')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      host.querySelector('input')!.focus();
    });
    await settle();
    expect(details().open).toBe(false);
    expect(focusedName()).toBe('input');
  });

  it('a roving-tabIndex=-1 interactive button or ARIA widget keeps the focus it just took', async () => {
    await render('#settings-tabpanel[role="tabpanel"], [data-testid="sibling-row"]');
    const tabbableWidget = host.querySelector<HTMLElement>('[data-testid="tabbable-widget"]');
    tabbableWidget?.setAttribute('tabindex', '0');
    for (const selector of [
      '[data-testid="roving-tab"]',
      '[data-testid="aria-option"]',
      '[data-testid="tabbable-widget"]',
    ]) {
      await toggle();
      menuItem().focus();
      const target = host.querySelector<HTMLElement>(selector)!;
      await act(async () => {
        target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        target.focus();
      });
      await settle();
      expect(details().open).toBe(false);
      expect(document.activeElement).toBe(target);
    }
  });

  it('an external tabIndex=-1 keyboard-interactive item (such as a review comment card) keeps focus and handles Enter/Escape', async () => {
    const onOpenComment = vi.fn();
    const onReturnToCanvas = vi.fn();
    await act(async () =>
      root.render(
        <>
          <ul>
            <li
              data-testid="review-comment-card"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === 'Escape') onReturnToCanvas();
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  onOpenComment();
                }
              }}
            >
              <p data-testid="review-comment-body">comment body</p>
            </li>
          </ul>
          <DismissibleDetails>
            <summary>more</summary>
            <div>
              <button type="button">item</button>
            </div>
          </DismissibleDetails>
        </>,
      ),
    );
    await toggle();
    menuItem().focus();
    const card = host.querySelector<HTMLLIElement>('[data-testid="review-comment-card"]')!;
    await act(async () => {
      host
        .querySelector('[data-testid="review-comment-body"]')!
        .dispatchEvent(new Event('pointerdown', { bubbles: true }));
      card.focus();
    });
    await settle();
    expect(details().open).toBe(false);
    expect(document.activeElement).toBe(card);
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onOpenComment).toHaveBeenCalledTimes(1);
    expect(onReturnToCanvas).toHaveBeenCalledTimes(1);
  });

  it('does not take focus when the menu never held it', async () => {
    await render();
    host.querySelector('input')!.focus();
    await toggle();
    await act(async () => {
      host.querySelector('[data-testid="blank"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    await settle();
    expect(details().open).toBe(false);
    expect(focusedName()).toBe('input');
  });

  it('keyboard focus moving away is left alone', async () => {
    await render();
    await toggle();
    menuItem().focus();
    await act(async () => host.querySelector('input')!.focus());
    await settle();
    expect(details().open).toBe(false);
    expect(focusedName()).toBe('input');
  });
});

it('Escape closes only the menu: the enclosing dialog does not also see it, and focus returns to the summary', async () => {
  const dialogKey = vi.fn();
  await act(async () =>
    root.render(
      <div role="dialog" onKeyDown={dialogKey}>
        <DismissibleDetails>
          <summary>more</summary>
          <div>
            <button type="button">item</button>
          </div>
        </DismissibleDetails>
      </div>,
    ),
  );
  await toggle();
  host.querySelector<HTMLButtonElement>('button')!.focus();
  await act(async () => {
    host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await settle();
  expect(details().open).toBe(false);
  expect(document.activeElement).toBe(details().querySelector('summary'));
  expect(dialogKey).not.toHaveBeenCalled();

  // Once closed it no longer swallows Escape, so the dialog can handle it.
  await act(async () => {
    host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(dialogKey).toHaveBeenCalledTimes(1);
});
