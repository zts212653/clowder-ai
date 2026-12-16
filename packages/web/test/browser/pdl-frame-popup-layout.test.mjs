import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';

const files = [
  'library/overlays.js',
  'library/css/controls.css',
  'library/css/chat.css',
  'library/css/thumb-choice.css',
];
const [overlays, ...styles] = await Promise.all(
  files.map((name) => readFile(new URL(`../../public/pdl/${name}`, import.meta.url), 'utf8')),
);

test(
  'centered frame dialogs fill their pane while other surfaces retain their layout',
  { timeout: 180_000 },
  async () => {
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(5000);
      await page.setContent(`<style>${styles.join('\n')}
      :root { --span-5: 240px; --unit: 4px; --sp-l: 16px; --sp-m: 12px;
        --sp-s: 8px; --row-h-1: 32px; --g-mod: 40px; }
      * { box-sizing: border-box; } body { margin: 0; }
      .scroll { overflow: auto; } .float-head { display: flex; }
    </style><main></main>`);
      await page.addScriptTag({
        content: `
        const PDL_COMPONENTS = {}, ENGINE_PARTS = {}, PDL_VIEWS = { panel: { popup: 'fixture' } };
        const unused = () => '', h = String, popX = () => '<button>Close</button>';
        const engineBack = unused, mdLite = unused, toastHtml = unused, undoBar = unused, copyFlash = unused;
        const pdlView = (id) => id === 'panel'
          ? '<iframe class="vw-widget" data-frame-size title="Plugin panel" srcdoc="<p style=height:1300px>Panel</p>" style="height:1200px"></iframe>'
          : '<section class="direct-view">Existing view</section>';
        ${overlays}
        window.openFixture = (popup) => {
          document.querySelector('main').innerHTML =
            '<div class="pop-host pop-' + (popup.at || 'center') + '">' +
            ENGINE_PARTS.framePopup('fixture', 'fixture-plugin', popup) + '</div>';
        };
      `,
      });
      const frame = page.locator('.plugin-frame-dialog');
      const checkCenter = async (at, width, height) => {
        await page.setViewportSize({ width, height });
        await page.evaluate((placement) => window.openFixture({ title: 'Frame', at: placement }), at);
        const box = await frame.boundingBox();
        assert.ok(box);
        assert.ok(Math.abs(box.width - Math.min(width * 0.92, 920)) < 1);
        assert.ok(Math.abs(box.x + box.width / 2 - width / 2) < 1);
        assert.ok(Math.abs(box.y + box.height / 2 - height / 2) < 1);
        assert.ok(box.height <= height * 0.85 + 1);
        const body = frame.locator('.scroll');
        const iframe = await frame.locator('iframe').boundingBox();
        assert.ok(iframe && Math.abs(iframe.width - (await body.evaluate((node) => node.clientWidth))) < 2);
        assert.ok(Math.abs(iframe.height - (await body.evaluate((node) => node.clientHeight))) < 2);
        const content = frame.locator('iframe').contentFrame().locator('p');
        assert.ok(
          await content.evaluate((node) => {
            const doc = node.ownerDocument.scrollingElement;
            doc.scrollTop = 300;
            return doc.scrollTop > 0;
          }),
        );
      };
      await checkCenter('center', 1440, 900);
      await checkCenter(undefined, 420, 740);

      await frame.locator('iframe').evaluate((node) => {
        node.style.height = '150px';
        node.srcdoc =
          '<style>body{margin:0;height:100vh;display:grid;grid-template-rows:40px 1fr 40px}</style>' +
          '<header>Feedback</header><main><textarea aria-label="Description"></textarea></main><footer>Send</footer>';
      });
      const shortFrame = await frame.locator('iframe').boundingBox();
      assert.ok(shortFrame && shortFrame.height >= 740 * 0.64, 'a viewport-sized form keeps a usable vertical pane');
      const description = frame.locator('iframe').contentFrame().getByRole('textbox', { name: 'Description' });
      await description.fill('Example feedback');
      assert.equal(await description.inputValue(), 'Example feedback');

      await page.evaluate(() => window.openFixture({ at: 'trigger', title: 'Trigger' }));
      const companion = await page.locator('.pop-trigger > .plugin-float').boundingBox();
      assert.equal(companion?.x, 68);
      assert.equal(companion?.width, 240);
      await page.evaluate(() => window.openFixture({ at: 'trigger', view: 'anchored' }));
      assert.equal(await page.locator('.pop-trigger > .direct-view').count(), 1);
      await page.evaluate(() => window.openFixture({ view: 'full' }));
      assert.equal(await page.locator('.pop-center > .direct-view').count(), 1);
      assert.equal(await frame.count(), 0);
    } finally {
      await browser.close();
    }
  },
);
