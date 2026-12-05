import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const [frame, fold, css] = await Promise.all(
  ['engine/frame.js', 'library/fold.js', 'library/css/stream.css'].map((file) =>
    readFile(new URL('../../public/pdl/' + file, import.meta.url), 'utf8'),
  ),
);
const treeObserver = frame.slice(frame.indexOf('const TREE_IN ='), frame.indexOf('/* ───────── 静止信号'));
const matchObserver = frame.slice(frame.indexOf('function treeMatch('), frame.indexOf('/* 视口附近'));

test('folds measure their connected DOM once per insertion batch and still react to resize', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.setContent('<style>' + css + ' main{width:960px;font:16px/24px monospace} p{margin:0}</style>');
    await page.addScriptTag({
      content:
        'const SETTLE={n:0}, S={}, STATE_ROOTS={}, LOCAL_NORM=[], ENGINE_PARTS={}, A={}, LIB_CATALOG={};' +
        'const h=String, tc=String, icon=()=>"", localSync=()=>{};' +
        treeObserver +
        matchObserver +
        fold,
    });

    const first = await page.evaluate(() => {
      const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
      window.foldReads = 0;
      let discardedReads = 0;
      Object.defineProperty(Element.prototype, 'scrollHeight', {
        ...native,
        get() {
          if (this.matches('.fold-in')) {
            if (this.closest('[data-fixture="discarded"]')) discardedReads++;
            else window.foldReads++;
          }
          return native.get.call(this);
        },
      });
      const stream = document.body.appendChild(document.createElement('main'));
      const batch = stream.appendChild(document.createElement('section'));
      batch.innerHTML = foldBox('bottom', 'entry', '<p>' + 'fold test phrase '.repeat(18) + '</p>', { height: 's' });
      const discarded = batch.appendChild(document.createElement('article'));
      discarded.dataset.fixture = 'discarded';
      discarded.innerHTML = foldBox('bottom', 'replaced', '<p>Stale preview</p>', { height: 's' });
      discarded.replaceWith(document.createElement('article'));
      treeFlush();
      return { reads: window.foldReads, discardedReads, foldable: batch.firstElementChild.dataset.foldable };
    });
    assert.deepEqual(first, { reads: 1, discardedReads: 0, foldable: '0' });

    await page.waitForFunction(() => window.foldReads > 1);
    const beforeResize = await page.evaluate(() => {
      document.querySelector('main').style.width = '185px';
      return window.foldReads;
    });
    await page.waitForFunction(() => document.querySelector('[data-fold]').dataset.foldable === '1');
    assert.ok((await page.evaluate(() => window.foldReads)) > beforeResize);

    await page.evaluate(() => A.fold({ k: 'entry' }));
    const opened = await page.locator('.fold').evaluate((node) => ({
      open: node.dataset.open,
      button: node.querySelector('button').getAttribute('aria-expanded'),
      height: node.querySelector('.fold-in').clientHeight,
    }));
    assert.equal(opened.open, 'true');
    assert.equal(opened.button, 'true');

    await page.evaluate(() => A.fold({ k: 'entry' }));
    const closed = await page.locator('.fold').evaluate((node) => ({
      open: node.dataset.open,
      button: node.querySelector('button').getAttribute('aria-expanded'),
      height: node.querySelector('.fold-in').clientHeight,
    }));
    assert.equal(closed.open, 'false');
    assert.equal(closed.button, 'false');
    assert.ok(closed.height < opened.height);
  } finally {
    await browser.close();
  }
});
