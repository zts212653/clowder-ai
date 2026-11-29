import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const MENU = 'details.account-menu';
async function shot(page, name) {
  const dir = process.env.F320_ACCOUNT_MENU_EVIDENCE_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name) });
}
const openLabels = (page) =>
  page.locator(`${MENU}[open] > summary`).evaluateAll((nodes) => nodes.map((n) => n.ariaLabel));
const focusedLabel = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);
const visiblePanels = (page) =>
  page
    .locator(`${MENU} > div`)
    .evaluateAll(
      (nodes) =>
        nodes.filter((n) => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden').length,
    );
/** Where the single open panel sits relative to its own "⋯" trigger. */
const geometry = (page) =>
  page.locator(`${MENU}[open]`).evaluate((details) => {
    const box = (node) => node.getBoundingClientRect().toJSON();
    const panel = details.querySelector(':scope > div');
    const rect = panel.getBoundingClientRect();
    return {
      panel: box(panel),
      trigger: box(details.querySelector('summary')),
      viewport: { width: innerWidth, height: innerHeight },
      hits: [
        [rect.left + 4, rect.top + 4],
        [rect.right - 4, rect.bottom - 4],
      ].map(([x, y]) => panel.contains(document.elementFromPoint(x, y))),
    };
  });
/** Show/hide and placement follow async events, so wait for the settled state rather than racing it. */
async function settled(page, read, accept, message) {
  const deadline = Date.now() + 5000;
  let value = await read();
  while (!accept(value) && Date.now() < deadline) {
    await page.waitForTimeout(50);
    value = await read();
  }
  assert.ok(accept(value), `${message}: ${JSON.stringify(value)}`);
  return value;
}
const expectVisiblePanels = (page, expected, message) =>
  settled(
    page,
    () => visiblePanels(page),
    (count) => count === expected,
    message,
  );
/** The panel hangs right-aligned directly below or above its own trigger; returns which side. */
async function expectAnchored(page, message) {
  const facts = await settled(
    page,
    () => geometry(page),
    ({ panel, trigger }) =>
      Math.abs(panel.right - trigger.right) <= 2 &&
      (Math.abs(panel.top - (trigger.bottom + 4)) <= 4 || Math.abs(panel.bottom - (trigger.top - 4)) <= 4),
    `${message}: the panel is not anchored to its own trigger`,
  );
  return { ...facts, side: facts.panel.top >= facts.trigger.bottom ? 'below' : 'above' };
}

/** Account row "⋯" menus float over the table; they must behave like menus, not like stacked disclosures. */
export function registerAccountMenuJourney(options) {
  test(
    'account row menus: one open at a time, dismissed by outside click / Escape / keyboard, closed after a pick, never clipped',
    { timeout: 300000 },
    async () => {
      const preview = options.preview();
      const page = await options.browser().newPage({ viewport: { width: 1280, height: 800 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      try {
        // A filtered run makes this the first visit, so `next dev` compiles /settings on demand.
        await page.goto(`${preview.url}/settings?s=accounts&shell=v2`, {
          waitUntil: 'domcontentloaded',
          timeout: 120000,
        });
        const summaries = page.locator(`${MENU} > summary`);
        await summaries.first().waitFor();
        const count = await summaries.count();
        assert.ok(count >= 3, `need at least three account rows with a menu, got ${count}`);
        const labels = await summaries.evaluateAll((nodes) => nodes.map((n) => n.ariaLabel));
        const withButtons = page.locator(MENU).filter({ has: page.locator('button', { hasText: '改备注' }) });

        // 1. Opening another row closes the previous one: at most one menu is ever open, and it sits at its own row.
        for (let i = 0; i < Math.min(count, 4); i++) {
          await summaries.nth(i).click();
          assert.deepEqual(await openLabels(page), [labels[i]], `after opening row ${i}`);
          await expectVisiblePanels(page, 1, `exactly one panel visible after opening row ${i}`);
          await expectAnchored(page, `row ${i}`);
        }
        await shot(page, 'account-menu-one-open.png');

        // 2. A click outside closes it; so does Escape, and Escape hands focus back to the "⋯" button.
        // Empty content-area margin to the left of the cards: a real, visible, non-interactive spot.
        await page.mouse.click(300, 400);
        assert.deepEqual(await openLabels(page), [], 'outside click');
        await expectVisiblePanels(page, 0, 'a closed menu leaves no visible panel behind');
        await shot(page, 'account-menu-outside-click-closed.png');
        await summaries.nth(1).click();
        assert.deepEqual(await openLabels(page), [labels[1]]);
        await page.keyboard.press('Escape');
        assert.deepEqual(await openLabels(page), [], 'Escape');
        assert.equal(await focusedLabel(page), labels[1], 'Escape returns focus to the trigger');
        await shot(page, 'account-menu-escape-focus-back.png');
        // Clicking empty space while the focus is inside the menu also hands it back to that row's "⋯".
        // Test both outer margin (focus drops to <body>), blank space inside #settings-tabpanel (tabIndex=-1),
        // and a non-interactive cell in another account row (<tr tabIndex=-1>).
        const keyed = withButtons.first();
        const keyedLabel = await keyed.locator('summary').evaluate((n) => n.ariaLabel);
        async function openKeyedAndTabIn() {
          await keyed.locator('summary').focus();
          await page.keyboard.press('Enter');
          // The panel becomes focusable once it is placed and visible; a keyboard user cannot beat that.
          await expectVisiblePanels(page, 1, 'keyboard-opened row shows its panel');
          await page.keyboard.press('Tab');
          const focusedIn = await page.evaluate(() => {
            const el = document.activeElement;
            return {
              tag: el?.tagName,
              text: el?.textContent?.slice(0, 20),
              inPanel: !!el?.closest('details.account-menu > div'),
            };
          });
          assert.equal(
            focusedIn.inPanel,
            true,
            `Tab moved the focus into the menu panel: ${JSON.stringify(focusedIn)}`,
          );
        }

        // 2a. Outer margin blank space (outside #settings-tabpanel).
        await openKeyedAndTabIn();
        await page.mouse.click(300, 400);
        assert.deepEqual(await openLabels(page), [], 'outside click with focus inside the menu');
        await settled(
          page,
          () => focusedLabel(page),
          (label) => label === keyedLabel,
          'outer blank-space click returns the focus to the row trigger',
        );

        // 2b. Blank space inside #settings-tabpanel (outside any account row, so focus lands on #settings-tabpanel).
        await openKeyedAndTabIn();
        const tabpanelBlank = await page.evaluate(() => {
          const tabpanel = document.getElementById('settings-tabpanel');
          if (!tabpanel) return null;
          const candidates = [...tabpanel.querySelectorAll('.account-directory, h2, h3, th, section'), tabpanel];
          for (const el of candidates) {
            const rect = el.getBoundingClientRect();
            const top = Math.max(rect.top, 4);
            const bottom = Math.min(rect.bottom, innerHeight - 4);
            const left = Math.max(rect.left, 4);
            const right = Math.min(rect.right, innerWidth - 4);
            if (bottom - top < 8 || right - left < 8) continue;
            for (const [fx, fy] of [
              [0.05, 0.5],
              [0.5, 0.5],
              [0.95, 0.5],
              [0.1, 0.15],
            ]) {
              const x = Math.round(left + (right - left) * fx);
              const y = Math.round(top + (bottom - top) * fy);
              const hit = document.elementFromPoint(x, y);
              if (
                hit &&
                tabpanel.contains(hit) &&
                !hit.closest(
                  'details.account-menu, tr[data-account-id], button, a[href], input, select, textarea, summary, [tabindex="0"]',
                )
              ) {
                return { x, y, inTabpanel: true, hitTag: hit.tagName, interactive: false };
              }
            }
          }
          return null;
        });
        assert.ok(
          tabpanelBlank && tabpanelBlank.inTabpanel && !tabpanelBlank.interactive,
          `need a real non-interactive point inside #settings-tabpanel: ${JSON.stringify(tabpanelBlank)}`,
        );
        await page.mouse.click(tabpanelBlank.x, tabpanelBlank.y);
        assert.deepEqual(await openLabels(page), [], 'tabpanel blank click closes the menu');
        await settled(
          page,
          () => focusedLabel(page),
          (label) => label === keyedLabel,
          'tabpanel blank click returns the focus to the row trigger',
        );
        await shot(page, 'account-menu-outside-click-focus-back.png');

        // 2c. Non-interactive provider cell in another visible row (<tr tabIndex=-1>).
        await openKeyedAndTabIn();
        const otherRowBlank = await keyed.evaluate((menu) => {
          const ownRow = menu.closest('tr[data-account-id]');
          for (const otherRow of document.querySelectorAll('tr[data-account-id]')) {
            if (otherRow === ownRow) continue;
            const cell = otherRow.querySelector('td.account-provider');
            if (!cell) continue;
            const rect = cell.getBoundingClientRect();
            if (rect.top < 4 || rect.bottom > innerHeight - 4) continue;
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const hit = document.elementFromPoint(x, y);
            if (
              hit &&
              otherRow.contains(hit) &&
              !hit.closest('details.account-menu, button, a[href], input, select, textarea, summary')
            ) {
              return { x, y, inOtherRow: true, interactive: false };
            }
          }
          return null;
        });
        assert.ok(
          otherRowBlank && otherRowBlank.inOtherRow && !otherRowBlank.interactive,
          `need a real non-interactive cell in another row: ${JSON.stringify(otherRowBlank)}`,
        );
        await page.mouse.click(otherRowBlank.x, otherRowBlank.y);
        assert.deepEqual(await openLabels(page), [], 'other-row blank cell click closes the menu');
        await settled(
          page,
          () => focusedLabel(page),
          (label) => label === keyedLabel,
          'other-row blank cell click returns the focus to the row trigger',
        );

        // 3. Keyboard only: opening the menu, then Tab through to another row's "⋯" closes the first menu.
        await summaries.nth(0).focus();
        await page.keyboard.press('Enter');
        assert.deepEqual(await openLabels(page), [labels[0]], 'keyboard open');
        let reached = null;
        for (let step = 0; step < 60 && reached === null; step++) {
          await page.keyboard.press('Tab');
          const label = await focusedLabel(page);
          if (label && label !== labels[0] && labels.includes(label)) reached = label;
        }
        assert.ok(reached, 'Tab should reach another row trigger');
        assert.deepEqual(await openLabels(page), [], 'focus left the first menu');
        await page.keyboard.press('Enter');
        assert.deepEqual(await openLabels(page), [reached], 'only the newly focused row is open');
        await expectVisiblePanels(page, 1, 'one panel visible after keyboard moves to the second row');
        await expectAnchored(page, 'keyboard-opened row');
        await shot(page, 'account-menu-keyboard-second-row.png');
        await page.keyboard.press('Escape');

        // 4. Bottom of the settings content area: scrolled to the end, the last row's trigger has too little room
        // below, so the panel must flip above it. It must stay hit-testable (not clipped by an overflow ancestor),
        // inside the viewport, and no scroll ancestor of the row may grow because it opened.
        const last = summaries.last();
        await last.scrollIntoViewIfNeeded();
        await last.evaluate((summary) => {
          for (let node = summary.parentElement; node; node = node.parentElement)
            if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node.scrollTop = node.scrollHeight;
        });
        const scrollHeights = () =>
          last.evaluate((summary) => {
            const heights = [document.documentElement.scrollHeight];
            for (let node = summary.parentElement; node; node = node.parentElement)
              if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(node).overflowY)) heights.push(node.scrollHeight);
            return heights;
          });
        const heightsBefore = await scrollHeights();
        await last.click();
        await expectVisiblePanels(page, 1, 'last row opens one panel');
        const bottom = await expectAnchored(page, 'last row');
        await shot(page, 'account-menu-last-row.png');
        const { panel, trigger, viewport, hits, side } = bottom;
        const roomBelow = viewport.height - trigger.bottom - 12;
        assert.ok(roomBelow < panel.height, `fixture assumption: too little room below the last row (${roomBelow}px)`);
        assert.equal(side, 'above', `no room below, so it flips above its trigger: ${JSON.stringify(bottom)}`);
        assert.ok(panel.top >= 0 && panel.bottom <= viewport.height, `inside the viewport: ${JSON.stringify(bottom)}`);
        assert.ok(panel.left >= 0 && panel.right <= viewport.width, `inside the viewport: ${JSON.stringify(bottom)}`);
        assert.deepEqual(
          hits,
          [true, true],
          `both corners hit-testable above clipped ancestors: ${JSON.stringify(bottom)}`,
        );
        assert.deepEqual(
          await scrollHeights(),
          heightsBefore,
          'opening the last row menu adds no scroll height anywhere',
        );
        await page.keyboard.press('Escape');

        // 5. Picking an item closes the menu and the action still happens (rename opens its form; nothing is saved).
        const renamable = withButtons;
        assert.ok((await renamable.count()) > 0, 'a registered account with a note menu exists');
        await renamable.first().locator('summary').click();
        await renamable.first().getByRole('button', { name: '改备注', exact: true }).click();
        assert.deepEqual(await openLabels(page), [], 'menu closes after the pick');
        await expectVisiblePanels(page, 0, 'no panel left visible after the pick');
        const renameInput = page.locator('.account-details form input').first();
        await renameInput.waitFor();
        await renameInput.scrollIntoViewIfNeeded();
        await shot(page, 'account-menu-after-pick.png');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    },
  );
}
