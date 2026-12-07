import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import 'tsx';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { BUSY_THREAD, CURRENT_THREAD, createChatProofApi } from './fixtures/f322-chat-real-page-data.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const rows = Array.from({ length: 65 }, (_, index) => ({
  id: `history-${index}`,
  threadId: BUSY_THREAD,
  from: { kind: 'user', userId: 'owner-proof' },
  content: `Original row ${index}\n\n${'A line of conversation.\n'.repeat(5)}`,
  timestamp: 1_795_953_000_000 + index * 1000,
}));

test(
  'cross-thread address loads and highlights the exact message at either scroll boundary',
  { timeout: 900_000 },
  async (t) => {
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const env = await createNextDevTestEnvironment('pdl-message-address');
    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = spawn(
      process.execPath,
      [path.join(web, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)],
      {
        cwd: web,
        env: env.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const output = [];
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
    let browser;
    try {
      const themes = themeRoots(env.distDirPath, path.join(web, 'public/pdl/themes'));
      const packages = await listPackages(themes);
      const themeData = new Map(
        await Promise.all(['default', 'v2'].map(async (id) => [id, await readPackage(themes, id)])),
      );
      // Cold Next compilation and source hydration can take longer than the jump itself.
      await waitForPage(`${origin}/thread/${CURRENT_THREAD}`, server, output, { timeoutMs: 600_000 });
      const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
      for (const [position, index, pageCount] of [
        ['oldest', 0, 5],
        ['latest', 64, 1],
      ]) {
        await t.test(position, async () => {
          const context = await browser.newContext({ viewport: { width: 1400, height: 760 }, serviceWorkers: 'block' });
          try {
            const target = rows[index].id;
            const href = `/thread/${BUSY_THREAD}?message=${target}`;
            const fixture = createChatProofApi(Date.now(), false, true);
            const historyReads = [];
            await context.route('**/*', async (route) => {
              const request = route.request();
              const url = new URL(request.url());
              if (url.origin !== origin && url.origin !== env.env.NEXT_PUBLIC_API_URL) return route.abort();
              if (!url.pathname.startsWith('/api/')) return route.continue();
              const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
              if (request.method() === 'OPTIONS') {
                return route.fulfill({
                  status: 204,
                  headers: {
                    ...headers,
                    'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
                    'access-control-allow-methods': 'GET, POST',
                  },
                });
              }
              if (url.pathname === '/api/config/console-themes') {
                return route.fulfill({ headers, json: { themes: { active: 'pkg:v2', customs: [] } } });
              }
              if (url.pathname === '/api/console-themes/packages')
                return route.fulfill({ headers, json: { packages } });
              const theme = themeData.get(url.pathname.split('/').at(-1));
              if (theme && url.pathname.startsWith('/api/console-themes/packages/'))
                return route.fulfill({ headers, json: theme });
              if (url.pathname === '/api/messages' && url.searchParams.get('threadId') === BUSY_THREAD) {
                const before = url.searchParams.get('before');
                const until = before ? rows.findIndex((row) => before.endsWith(`:${row.id}`)) : rows.length;
                assert.ok(until > 0, `unexpected history cursor ${before}`);
                const start = Math.max(0, until - 15);
                const messages = rows.slice(start, until);
                historyReads.push({ before, ids: messages.map((row) => row.id) });
                return route.fulfill({ headers, json: { messages, hasMore: start > 0 } });
              }
              const response = fixture.respond(request, url) ?? { status: 404, body: '{}' };
              return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
            });
            const page = await context.newPage();
            await page.addInitScript(() => localStorage.setItem('cat-cafe:shell-presentation', 'v2'));
            const errors = [];
            page.on('pageerror', (error) =>
              errors.push(error.stack?.split('\n').slice(0, 5).join('\n') ?? error.message),
            );
            page.on('console', (message) => {
              if (message.text().includes('[clowder:renderer-fatal]')) errors.push(message.text());
            });
            await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
            await page
              .locator('#stream')
              .waitFor({ timeout: 110_000 })
              .catch(async (error) => {
                const body = await page.locator('body').innerText();
                throw new Error(
                  `source conversation unavailable: ${body.slice(0, 500)}\n${errors.join('\n')}\n${output.join('').slice(-1600)}`,
                  { cause: error },
                );
              });
            const oldDocument = await page.evaluate(() => performance.timeOrigin);
            // The plugin emits this plain same-origin anchor. Let the browser perform a real document navigation.
            await page.evaluate((href) => {
              const link = document.createElement('a');
              link.href = href;
              link.textContent = 'Open source';
              link.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;background:white';
              document.body.append(link);
            }, href);
            await page.getByRole('link', { name: 'Open source', exact: true }).evaluate((link) => link.click());
            await page.waitForURL((url) => url.pathname === `/thread/${BUSY_THREAD}`, {
              waitUntil: 'domcontentloaded',
              timeout: 15_000,
            });
            assert.notEqual(await page.evaluate(() => performance.timeOrigin), oldDocument);
            const landed = await page
              .waitForFunction(
                (target) => {
                  const stream = document.getElementById('stream');
                  const row = stream?.querySelector(`[data-stream] > [data-mid="${target}"].emph`);
                  if (!row) return false;
                  const viewport = stream.getBoundingClientRect();
                  const rect = row.getBoundingClientRect();
                  const overlap = Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top);
                  return (
                    overlap >= Math.min(rect.height, viewport.height) - 2 && {
                      rowRect: { top: rect.top, bottom: rect.bottom },
                      viewportRect: { top: viewport.top, bottom: viewport.bottom },
                      overlap,
                      scrollTop: stream.scrollTop,
                      topLimit: stream.clientHeight - stream.scrollHeight,
                      query: new URL(location.href).searchParams.get('message'),
                    }
                  );
                },
                target,
                { timeout: 12_000 },
              )
              .then((value) => value.jsonValue())
              .catch((error) => {
                throw new Error(
                  `${position}: ${page.url()} history=${JSON.stringify(historyReads)} errors=${JSON.stringify(errors)}`,
                  { cause: error },
                );
              });
            assert.equal(landed.query, target);
            assert.ok(
              Math.abs(landed.scrollTop - (position === 'oldest' ? landed.topLimit : 0)) <= 2,
              JSON.stringify(landed),
            );
            assert.equal(historyReads.length, pageCount);
            assert.equal(historyReads[0].ids.includes(target), position === 'latest');
            if (position === 'oldest') assert.ok(historyReads.some((read) => read.before && read.ids.includes(target)));
            await page.waitForTimeout(500);
            assert.equal(
              new URL(page.url()).searchParams.get('message'),
              target,
              'the passive reading bookmark must keep the explicit target',
            );
            t.diagnostic(`${position}: ${target}, ${historyReads.length} page reads, ${JSON.stringify(landed)}`);
            if (position === 'latest') {
              const stream = page.locator('#stream');
              await stream.hover();
              await page.mouse.wheel(0, -713);
              await page.waitForFunction((target) => {
                const bookmark = new URL(location.href).searchParams.get('message');
                return bookmark && bookmark !== target;
              }, target);
              const before = await page.evaluate(() => {
                const stream = document.getElementById('stream');
                const top = stream.getBoundingClientRect().top;
                const row = Array.from(stream.querySelectorAll('[data-stream] > [data-mid]')).find(
                  (node) => node.getBoundingClientRect().top >= top,
                );
                return {
                  mid: row.dataset.mid,
                  offset: row.getBoundingClientRect().top - top,
                  search: location.search,
                  hash: location.hash,
                };
              });
              await page.locator('button[data-entry="settings"]').filter({ visible: true }).first().click();
              await page.waitForFunction((hash) => location.hash !== hash, before.hash);
              await page.locator('button[data-entry="cafe"]').filter({ visible: true }).first().click();
              await page.waitForFunction((hash) => location.hash === hash, before.hash);
              await page.waitForTimeout(500); // Let any erroneously replayed smooth jump finish.
              const restored = await page.evaluate((mid) => {
                const stream = document.getElementById('stream');
                const row = stream.querySelector(`[data-stream] > [data-mid="${CSS.escape(mid)}"]`);
                return {
                  offset: row.getBoundingClientRect().top - stream.getBoundingClientRect().top,
                  search: location.search,
                };
              }, before.mid);
              assert.equal(restored.search, before.search, 'Settings must keep the reading bookmark');
              assert.ok(
                Math.abs(restored.offset - before.offset) <= 2,
                `Settings replayed the message address and shifted the reading row: ${JSON.stringify({ before, restored })}`,
              );
            }
          } finally {
            await context.close();
          }
        });
      }
    } finally {
      await browser?.close();
      await stopServer(server);
      await env.cleanup();
    }
  },
);
