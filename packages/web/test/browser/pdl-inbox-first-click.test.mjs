import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const [core, frame] = await Promise.all(
  ['core.js', 'frame.js'].map((file) => readFile(new URL('../../public/pdl/engine/' + file, import.meta.url), 'utf8')),
);
const nodeIdentity = core.slice(core.indexOf('const NODE_HTML'), core.indexOf('function treeKey('));
const patchChildren = frame.slice(frame.indexOf('function groupsOf('), frame.indexOf('function sameShape('));

test('a new rail entry between mouse down and up does not interrupt the inbox click', async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <style>.cells{display:flex;flex-direction:column;height:200px}.cells-flex{flex:1}</style>
      <div class="cells">
        <span class="citem" data-ckey="brand"><button>Brand</button></span>
        <span class="cells-flex"></span>
        <span class="citem" data-ckey="inbox"><button>Inbox</button></span>
        <span class="citem" data-ckey="settings"><button>Settings</button></span>
      </div>
    `);
    await page.addScriptTag({ content: nodeIdentity + patchChildren });
    const inbox = page.getByRole('button', { name: 'Inbox' });
    await inbox.evaluate((button) => {
      window.pressedInbox = button;
      window.inboxClicks = 0;
      button.addEventListener('click', () => window.inboxClicks++);
    });
    await inbox.hover();
    await page.mouse.down();
    const sameButton = await page.evaluate(() => {
      const rail = document.querySelector('.cells');
      const next = rail.cloneNode(true);
      const plugin = document.createElement('span');
      plugin.className = 'citem';
      plugin.dataset.ckey = 'plugin:late';
      plugin.innerHTML = '<button>Late plugin</button>';
      next.insertBefore(plugin, next.querySelector('.cells-flex'));
      patchKids(rail, next);
      return rail.querySelector('[data-ckey="inbox"] button') === window.pressedInbox;
    });
    await page.mouse.up();
    assert.deepEqual([sameButton, await page.evaluate(() => window.inboxClicks)], [true, 1]);
  } finally {
    await browser.close();
  }
});
