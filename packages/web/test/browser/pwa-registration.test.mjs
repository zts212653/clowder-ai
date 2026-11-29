import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';

const registrationPath = '/pwa-register.js';

test('the app can run with blocked Service Workers and still register on a normal browser', async (t) => {
  const registration = await readFile(new URL(`../../public${registrationPath}`, import.meta.url));
  const server = createServer((request, response) => {
    if (request.url === registrationPath) {
      return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(registration);
    }
    if (request.url === '/sw.js') {
      return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(`
        self.addEventListener('install', () => self.skipWaiting());
        self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
      `);
    }
    response
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<!doctype html><body><main>QA</main><script src="${registrationPath}"></script></body>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());

  for (const serviceWorkers of ['block', 'allow']) {
    await t.test(serviceWorkers, async (mode) => {
      const context = await browser.newContext({ serviceWorkers });
      mode.after(() => context.close());
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const blocked =
        serviceWorkers === 'block'
          ? page.waitForEvent('console', {
              predicate: (message) => message.text() === 'Service Worker registration blocked by Playwright',
            })
          : undefined;
      await page.goto(origin);
      if (blocked) {
        await blocked;
        assert.deepEqual(
          await page.evaluate(() =>
            navigator.serviceWorker.getRegistrations().then((items) => items.map((item) => item.scope)),
          ),
          [],
        );
      } else {
        await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
        assert.equal(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL), `${origin}/sw.js`);
      }
      assert.deepEqual(errors, []);
    });
  }
});
