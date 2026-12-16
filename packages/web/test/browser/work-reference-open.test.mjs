import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import 'tsx';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { CURRENT_THREAD, createChatProofApi } from './fixtures/f322-chat-real-page-data.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const reference = { contentRef: `work:${'b'.repeat(64)}`, ownerRevision: 1 };
const title = 'Fixed HTML mindmap';
const html =
  '<!doctype html><html><body><h1>Original fixed version</h1><button id="expand">Expand node</button><p id="node" hidden>Original node detail</p><script>document.getElementById("expand").addEventListener("click",()=>document.getElementById("node").hidden=false)</script></body></html>';

test(
  'a fixed HTML chat card opens, runs in its sandbox, and shows an unreadable version without cached content',
  { timeout: 300_000 },
  async (t) => {
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const env = await createNextDevTestEnvironment('work-reference-open');
    const port = await findFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = spawn(
      process.execPath,
      [path.join(web, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)],
      { cwd: web, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const output = [];
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
    let browser;
    try {
      const roots = themeRoots(env.distDirPath, path.join(web, 'public/pdl/themes'));
      const packages = await listPackages(roots);
      const themes = new Map(
        await Promise.all(['default', 'dsh-system'].map(async (id) => [id, await readPackage(roots, id)])),
      );
      await waitForPage(`${origin}/thread/${CURRENT_THREAD}`, server, output, { timeoutMs: 180_000 });
      browser = await chromium.launch({ headless: true });
      for (const active of ['sys:1', 'pkg:dsh-system'])
        await t.test(active, async () => {
          const context = await browser.newContext({
            viewport: { width: 1440, height: 1000 },
          });
          const fixture = createChatProofApi(Date.now(), false, true);
          let failure = 0;
          const reads = [];
          const artifact = {
            type: 'widget',
            name: title,
            catId: 'codex-astra',
            createdAt: 1,
            sourceMessageId: null,
            work: { ...reference, currentOwnerRevision: 2 },
          };
          try {
            await context.route('**/*', async (route) => {
              const request = route.request(),
                url = new URL(request.url());
              if (url.origin !== origin && url.origin !== env.env.NEXT_PUBLIC_API_URL) return route.abort();
              if (!url.pathname.startsWith('/api/')) return route.continue();
              const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
              const reply = (json, status = 200) => route.fulfill({ headers, json, status });
              if (request.method() === 'OPTIONS')
                return route.fulfill({
                  status: 204,
                  headers: {
                    ...headers,
                    'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
                    'access-control-allow-methods': 'GET, POST',
                  },
                });
              if (url.pathname === '/api/config/console-themes') return reply({ themes: { active, customs: [] } });
              if (url.pathname === '/api/console-themes/packages') return reply({ packages });
              if (url.pathname.startsWith('/api/console-themes/packages/'))
                return reply(themes.get(url.pathname.split('/').at(-1)));
              if (url.pathname === '/api/messages')
                return reply({
                  messages: [
                    {
                      id: 'original-html-message',
                      threadId: CURRENT_THREAD,
                      from: { kind: 'agent', catId: 'codex-astra' },
                      type: 'assistant',
                      catId: 'codex-astra',
                      timestamp: Date.now(),
                      content: '',
                      mentions: [],
                      extra: {
                        rich: {
                          v: 1,
                          blocks: [
                            {
                              id: 'original-html-card',
                              kind: 'card',
                              v: 1,
                              title,
                              bodyMarkdown: 'Original saved work',
                              meta: { kind: 'work_reference', reference, mediaType: 'text/html' },
                            },
                          ],
                        },
                      },
                    },
                  ],
                  hasMore: false,
                });
              if (url.pathname.endsWith('/artifacts')) return reply({ artifacts: [], total: 0, complete: true });
              if (url.pathname === '/api/works/resolve-file') {
                assert.equal(url.searchParams.get('contentRef'), reference.contentRef);
                assert.equal(url.searchParams.get('ownerRevision'), '1');
                reads.push('resolve-file');
                if (failure) return reply({ error: failure === 403 ? 'access_denied' : 'read_failed' }, failure);
                return reply({ artifact });
              }
              if (url.pathname === '/api/works/command') {
                const body = request.postDataJSON();
                assert.equal(body.threadId, CURRENT_THREAD);
                assert.deepEqual(body.command.reference, reference);
                assert.ok(['read', 'read-body'].includes(body.command.action));
                reads.push(body.command.action);
                if (failure) return reply({ error: failure === 403 ? 'access_denied' : 'read_failed' }, failure);
                return reply(
                  body.command.action === 'read'
                    ? {
                        reference,
                        currentOwnerRevision: 2,
                        description: { mediaType: 'text/html' },
                        version: { title },
                      }
                    : { reference, mediaType: 'text/html', html },
                );
              }
              const response = fixture.respond(request, url) ?? { status: 404, body: '{}' };
              return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
            });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', (error) => errors.push(error.message));
            await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
            const button = page.locator('[data-act="workOpen"][data-rev="1"]');
            await button.waitFor({ timeout: 90_000 });
            await button.click();
            const frame = page.locator('iframe[srcdoc*="Original fixed version"]');
            const expandNode = async () => {
              await frame.waitFor({ timeout: 15_000 });
              assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
              const content = frame.contentFrame();
              await content.getByText('Original fixed version', { exact: true }).waitFor();
              // Wait for the host to apply the sandbox frame's measured height before targeting its contents.
              await page.evaluate(() => window.__settled());
              await content.getByRole('button', { name: 'Expand node', exact: true }).click();
              await content.getByText('Original node detail', { exact: true }).waitFor();
            };
            await expandNode();
            const panel = page.locator('[data-view="page.work"]:visible');
            const preview = panel.getByRole('button', { name: '预览', exact: true });
            const source = panel.getByRole('button', { name: '源码', exact: true });
            const save = panel.getByRole('button', { name: '下载', exact: true });
            assert.equal(await preview.getAttribute('aria-pressed', { timeout: 5000 }), 'true');
            await source.click();
            assert.equal(await panel.locator('pre').textContent(), html);
            assert.equal(await panel.locator('pre script').count(), 0);
            const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
            assert.equal(await readFile(await download.path(), 'utf8'), html);
            await preview.click();
            await expandNode();
            assert.deepEqual(reads.slice(-2), ['read', 'read-body']);
            if (process.env.WORK_OPEN_EVIDENCE_DIR) {
              await mkdir(process.env.WORK_OPEN_EVIDENCE_DIR, { recursive: true });
              await page.screenshot({
                path: path.join(process.env.WORK_OPEN_EVIDENCE_DIR, `${active.replace(':', '-')}.png`),
              });
            }
            failure = 500;
            const failedReadStart = reads.length;
            await button.click();
            await page.getByText('小组件没读出来').waitFor({ timeout: 5000 });
            assert.equal(await frame.count(), 0);
            assert.deepEqual(reads.slice(failedReadStart), ['resolve-file']);
            failure = 0;
            await page.locator('[data-act="cafeWidgetRetry"]').click();
            await frame.contentFrame().getByText('Original fixed version', { exact: true }).waitFor({ timeout: 5000 });
            await source.click();
            failure = 403;
            const deniedReadStart = reads.length;
            await button.click();
            await page.getByText('这个小组件已经读不到了').waitFor({ timeout: 5000 });
            assert.equal(await frame.count(), 0);
            assert.equal(await panel.locator('pre').count(), 0);
            assert.equal(await save.count(), 0);
            assert.deepEqual(reads.slice(deniedReadStart), ['resolve-file']);
            assert.deepEqual(errors, []);
            if (process.env.WORK_OPEN_EVIDENCE_DIR)
              await writeFile(
                path.join(process.env.WORK_OPEN_EVIDENCE_DIR, `${active.replace(':', '-')}.json`),
                JSON.stringify({ active, reads, errors, origin, reference }, null, 2),
              );
          } catch (error) {
            const page = context.pages()[0];
            console.error(
              JSON.stringify({ active, reads, body: (await page.locator('body').innerText()).slice(-1500) }),
            );
            throw error;
          } finally {
            await context.close();
          }
        });
    } finally {
      await browser?.close();
      await stopServer(server);
      await env.cleanup();
    }
  },
);
