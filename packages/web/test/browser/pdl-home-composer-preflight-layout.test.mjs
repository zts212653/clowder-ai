import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

test('lays out home Git and index with the primary actions until the composer is narrow', async () => {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 600 } });
    const css = await Promise.all(
      ['edit-layout.css', 'chat.css'].map((name) =>
        readFile(new URL(`../../public/pdl/library/css/${name}`, import.meta.url), 'utf8'),
      ),
    );
    await page.setContent(`
      <style>${css.join('\n')}</style>
      <style>
        .composer { width: 952px; --ctl-s: 32px; --ctl-m: 32px; }
        .cells-row { flex-wrap: wrap; column-gap: 8px; }
      </style>
      <section data-view="cafe.home">
        <div class="composer">
          <input id="home-title">
          <div class="cells cells-row" data-cells="composer.bar">
            <span class="citem" data-ckey="bar.proj"><button class="target">Project</button></span>
            <span class="citem" data-ckey="bar.git"><button>Git</button></span>
            <span class="citem" data-ckey="bar.index"><button>Index · changed</button></span>
            <span class="cells-flex"></span>
            <span class="citem" data-ckey="bar.target"><button class="target">Recipient</button></span>
            <span class="citem" data-ckey="bar.send"><button class="send">Send</button></span>
          </div>
        </div>
      </section>
    `);
    const row = (key) =>
      page.locator(`[data-ckey="bar.${key}"] button`).evaluate((button) => {
        const { top, height } = button.getBoundingClientRect();
        return top + height / 2;
      });
    const desktopRow = await row('send');
    assert.equal(await row('git'), desktopRow);
    assert.equal(await row('index'), desktopRow);
    assert.equal(await row('target'), desktopRow);

    await page.locator('.composer').evaluate((composer) => {
      composer.style.width = '460px';
    });
    const narrowRow = await row('send');
    assert.equal(await row('target'), narrowRow);
    assert.ok((await row('git')) > narrowRow);
    assert.equal(await row('index'), await row('git'));
  } finally {
    await browser.close();
  }
});
