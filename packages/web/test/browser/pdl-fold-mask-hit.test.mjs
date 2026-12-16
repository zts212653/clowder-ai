import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const skin = 'themes/default/components/yukis-nest/pending-decisions';
const [stream, fold, css, theme] = await Promise.all(
  ['library/css/stream.css', 'library/fold.js', `${skin}.css`, `${skin}.js`].map((path) =>
    readFile(new URL(`../../public/pdl/${path}`, import.meta.url), 'utf8'),
  ),
);
const maskClicks = theme.slice(
  theme.indexOf('/* --- 04-fold-mask-expand.js'),
  theme.indexOf('/* --- 05-mission-hub.js'),
);

test('bottom folds keep the toggle and the surrounding fade independently clickable', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent(`<style>${stream}${css}
      :root { --ic-m: 18px; --ctl-s: 28px; --sp-hair: 2px; --sp-xs: 4px }
      main { width: 315px; margin: auto; font: 16px/24px sans-serif }
    </style><main></main>`);
    await page.addScriptTag({
      content: `
        const S={}, STATE_ROOTS={}, LOCAL_NORM=[], ENGINE_PARTS={}, A={}, OWN={}, LIB_CATALOG={};
        const h=String, tc=String, icon=()=>'⌄', localSync=()=>{}, treeIn=()=>{}, treeMatch=()=>{};
        const bundledThemeOwnsHooks=()=>true;
        ${fold}
        ${maskClicks}
        document.querySelector('main').innerHTML = foldBox('bottom', 'proposal', 'preview '.repeat(80), { height: 's' });
        foldMeasure(document.querySelector('.fold'));
        document.addEventListener('click', event => {
          const button = event.target.closest('.fold-tg');
          if (button) A.fold(button.dataset, button);
        });`,
    });
    const toggle = page.locator('button.fold-tg');
    for (const width of [1278, 420]) {
      await page.setViewportSize({ width, height: 740 });
      const { hit, edge, y } = await toggle.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const y = rect.y + rect.height / 2;
        const edge = button.parentElement.getBoundingClientRect().left + 12;
        return { hit: button.contains(document.elementFromPoint(rect.x + rect.width / 2, y)), edge, y };
      });
      assert.equal(hit, true);
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await page.mouse.click(edge, y);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await toggle.click();
    }
  } finally {
    await browser.close();
  }
});
