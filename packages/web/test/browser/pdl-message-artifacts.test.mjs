import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { register } from 'tsx/esm/api';

register();
const { startArtifactPreview } = await import('./fixtures/message-artifacts-server.mts');

for (const theme of ['sys:1', 'pkg:test-overlay'])
  test(
    'file selection and its reader commit together around a later missing navigation / ' + theme,
    { timeout: 60000 },
    async (t) => {
      const app = await startArtifactPreview();
      const browser = await chromium.launch({ headless: true });
      const { absolute } = await (await fetch(app.url + '/fixture-paths')).json();
      await writeFile(absolute.replace(/SOP\.md$/, 'Keep.md'), '# Keep file\n');
      await rename(absolute, absolute + '.moved');
      try {
        for (const source of ['artifact', 'absolute', 'file-tab'])
          for (const phase of ['before', 'after'])
            await t.test(theme + ' / ' + source + ' / ' + phase, async () => {
              const page = await browser.newPage();
              let release;
              const released = new Promise((resolve) => {
                release = resolve;
              });
              let received;
              const firstResponse = new Promise((resolve) => {
                received = resolve;
              });
              try {
                await page.route('**/api/workspace/file?*', async (route) => {
                  const response = await route.fetch();
                  if (new URL(route.request().url()).searchParams.get('path') === 'docs/Latest.md') {
                    received();
                    await released;
                  }
                  await route.fulfill({ response });
                });
                await page.goto(app.url + '/?theme=' + theme + '&quote-case=files');
                await page.waitForFunction(() => window.artifactFixtureReady);
                if (source === 'file-tab') {
                  await page.evaluate(() => A.wsFile({ p: 'docs/Latest.md', w: 'thread-fixture' }));
                  release();
                  await page.getByText('Latest file', { exact: false }).first().waitFor();
                  await page.unroute('**/api/workspace/file?*');
                }
                await page.evaluate(() => A.wsFile({ p: 'docs/Keep.md', w: 'thread-fixture' }));
                await page.getByText('Keep file', { exact: false }).first().waitFor();
                await page.evaluate((phase) => {
                  window.artifactOpenRequests = [];
                  const open = A.fileOpen,
                    action = chatPort.action;
                  A.fileOpen = (args) => {
                    const pending = open(args);
                    window.artifactOpenRequests.push(pending);
                    return pending;
                  };
                  chatPort.action = async (...args) => {
                    const latest = ['fileOpen', 'fileOpenPath'].includes(args[0]) && args[1].p.endsWith('Latest.md');
                    const pause = async () => {
                      window.artifactHostPaused = true;
                      await new Promise((resolve) => {
                        window.artifactReleaseHost = resolve;
                      });
                    };
                    if (latest && phase === 'before') await pause();
                    const result = await action(...args);
                    if (latest && phase === 'after') await pause();
                    return result;
                  };
                }, phase);
                const row = page.locator('[data-mid="reply-1"] .artifact-prose');
                if (source === 'artifact') await row.locator('button[data-v="docs/Latest.md"]').click();
                else if (source === 'file-tab')
                  await page
                    .locator('[role="tab"] [data-op="show"][data-r="panel"]')
                    .filter({ hasText: 'Latest.md' })
                    .first()
                    .click();
                else
                  await page.evaluate(
                    (path) => {
                      window.artifactLatestOpen = A.wsFile({ p: path });
                    },
                    absolute.replace(/SOP\.md$/, 'Latest.md'),
                  );
                await page.waitForFunction(() => window.artifactHostPaused);
                if (source === 'file-tab' && phase === 'before')
                  assert.equal(
                    await page.getByText('Keep file', { exact: false }).first().isVisible(),
                    false,
                    'a newly selected tab must not display the previous file while its host action is pending',
                  );
                if (phase === 'after' && source !== 'file-tab') await firstResponse;
                const selected = await page.evaluate(() => projectFiles[rtCur('panel')].p);
                await row.locator('button[data-v="docs/SOP.md"]').click();
                await page.waitForFunction(() => document.body.textContent.includes(tc('workbench.file.unreadable')));
                await page.evaluate(() => window.artifactReleaseHost());
                release();
                await page.evaluate(
                  (source) => (source === 'artifact' ? window.artifactOpenRequests[0] : window.artifactLatestOpen),
                  source,
                );
                await page.waitForLoadState('networkidle');
                const preview = await page.evaluate(() => ({
                  tab: projectFiles[rtCur('panel')].p,
                  path: chatPort.data.project.workbench.opened?.file.path,
                  content: chatPort.data.project.workbench.opened?.file.content,
                }));
                const title = selected === 'docs/Keep.md' ? 'Keep file' : 'Latest file';
                assert.deepEqual(preview, { tab: selected, path: selected, content: '# ' + title + '\n' });
                assert.equal(selected, phase === 'before' && source !== 'file-tab' ? 'docs/Keep.md' : 'docs/Latest.md');
                assert.ok(await page.getByText(title, { exact: false }).first().isVisible());
                console.log(theme, source, phase, 'selection and reader agree:', preview);
              } finally {
                await page.evaluate(() => window.artifactReleaseHost?.()).catch(() => {});
                release();
                await page.close();
              }
            });
      } finally {
        await browser.close();
        await app.close();
      }
    },
  );

test('a missing file navigation leaves the selected file body able to finish', { timeout: 60000 }, async (t) => {
  const app = await startArtifactPreview();
  const browser = await chromium.launch({ headless: true });
  const { absolute } = await (await fetch(app.url + '/fixture-paths')).json();
  await rename(absolute, absolute + '.moved');
  try {
    for (const theme of ['sys:1', 'pkg:test-overlay'])
      await t.test(theme, async () => {
        const page = await browser.newPage();
        let release, received;
        const released = new Promise((resolve) => {
          release = resolve;
        });
        const firstResponse = new Promise((resolve) => {
          received = resolve;
        });
        try {
          await page.route('**/api/workspace/file?*', async (route) => {
            const response = await route.fetch();
            if (new URL(route.request().url()).searchParams.get('path') === 'docs/Latest.md') {
              received({ status: response.status(), body: await response.json() });
              await released;
            }
            await route.fulfill({ response });
          });
          await page.goto(app.url + '/?theme=' + theme + '&quote-case=files');
          await page.waitForFunction(() => window.artifactFixtureReady);
          const row = page.locator('[data-mid="reply-1"] .artifact-prose');
          await row.locator('button[data-v="docs/Latest.md"]').click();
          const content = await firstResponse;
          assert.equal(content.status, 200);
          assert.equal(content.body.content, '# Latest file\n');
          await page.waitForFunction(() => projectFiles[rtCur('panel')]?.p === 'docs/Latest.md');
          const missing = page.waitForResponse(
            (response) =>
              response.url().endsWith('/api/workspace/chat-references') &&
              response.request().postDataJSON().groups[0].references[0] === 'docs/SOP.md',
          );
          await row.locator('button[data-v="docs/SOP.md"]').click();
          const resolution = await (await missing).json();
          assert.equal(resolution.groups[0].results[0].target.kind, 'missing');
          await page.waitForFunction(() => document.body.textContent.includes(tc('workbench.file.unreadable')));
          assert.equal(await page.evaluate(() => projectFiles[rtCur('panel')].p), 'docs/Latest.md');
          release();
          await page.waitForLoadState('networkidle');
          const preview = await page.evaluate(() => ({
            tab: projectFiles[rtCur('panel')].p,
            path: chatPort.data.project.workbench.opened?.file.path,
            content: chatPort.data.project.workbench.opened?.file.content,
          }));
          assert.deepEqual(preview, { tab: 'docs/Latest.md', path: 'docs/Latest.md', content: '# Latest file\n' });
          assert.ok(await page.getByText('Latest file', { exact: false }).first().isVisible());
          console.log(theme, 'missing navigation preserves selected body:', preview);
        } finally {
          release();
          await page.close();
        }
      });
  } finally {
    await browser.close();
    await app.close();
  }
});

test(
  'late message file responses respect newer file requests and conversation switches',
  { timeout: 60000 },
  async (t) => {
    const app = await startArtifactPreview();
    const browser = await chromium.launch({ headless: true });
    try {
      for (const theme of ['sys:1', 'pkg:test-overlay'])
        for (const replacement of ['artifact', 'workbench', 'thread', 'round-trip']) {
          await t.test(theme + ' / ' + replacement, async () => {
            const page = await browser.newPage();
            let release;
            const released = new Promise((resolve) => {
              release = resolve;
            });
            let received;
            const firstResponse = new Promise((resolve) => {
              received = resolve;
            });
            try {
              await page.route('**/api/workspace/chat-references', async (route) => {
                const response = await route.fetch();
                if (route.request().postDataJSON().groups[0].references[0] === 'docs/SOP.md') {
                  received();
                  await released;
                }
                await route.fulfill({ response });
              });
              await page.goto(app.url + '/?theme=' + theme + '&quote-case=files');
              await page.waitForFunction(() => window.artifactFixtureReady);
              await page.evaluate(() => {
                window.artifactOpenRequests = [];
                const open = A.fileOpen;
                A.fileOpen = (args) => {
                  const request = open(args);
                  window.artifactOpenRequests.push(request);
                  return request;
                };
              });
              const row = page.locator('[data-stream] > [data-mid="reply-1"]');
              const entry = replacement === 'thread' ? '[data-artifact-dock]' : '.artifact-prose';
              await row.locator(entry + ' button[data-v="docs/SOP.md"]').click();
              await firstResponse;
              if (replacement === 'artifact') {
                await row.locator('.artifact-prose button[data-v="docs/Latest.md"]').click();
                await page.getByText('Latest file', { exact: false }).first().waitFor();
              } else if (replacement === 'workbench') {
                await page.evaluate(() => A.wsFile({ p: 'docs/Latest.md', w: 'thread-fixture' }));
                await page.getByText('Latest file', { exact: false }).first().waitFor();
              } else {
                await page.locator('[data-act="thread"][data-id="other-thread"]').first().click();
                await page.getByText('Conversation B current body', { exact: false }).waitFor();
                if (replacement === 'round-trip') {
                  await page.locator('[data-act="thread"][data-id="pdl-test"]').first().click();
                  await row.locator('.artifact-prose button[data-v="docs/Latest.md"]').waitFor();
                }
              }
              release();
              const result = await page.evaluate(() => window.artifactOpenRequests[0]);
              const opened = await page.evaluate(() => window.artifactOpenedFiles.map((file) => file.path));
              assert.deepEqual(
                opened,
                replacement === 'artifact' || replacement === 'workbench' ? ['docs/Latest.md'] : [],
              );
              assert.equal(result, false);
              if (replacement === 'thread')
                assert.ok(await page.getByText('Conversation B current body', { exact: false }).isVisible());
              console.log(theme, replacement, 'late response ignored; opened:', opened);
            } finally {
              release();
              await page.close();
            }
          });
        }
    } finally {
      await browser.close();
      await app.close();
    }
  },
);

for (const theme of ['sys:1', 'pkg:test-overlay'])
  test(
    'late absolute-path resolution cannot retarget the real workbench file reader / ' + theme,
    { timeout: 60000 },
    async (t) => {
      const app = await startArtifactPreview();
      const browser = await chromium.launch({ headless: true });
      try {
        for (const replacement of ['artifact', 'workbench', 'file-tab', 'thread', 'round-trip'])
          await t.test(theme + ' / ' + replacement, async () => {
            const page = await browser.newPage();
            let release, received;
            const released = new Promise((resolve) => {
              release = resolve;
            });
            const firstResponse = new Promise((resolve) => {
              received = resolve;
            });
            const reads = [];
            page.on('request', (request) => {
              const url = new URL(request.url());
              if (url.pathname === '/api/workspace/file') reads.push(url.searchParams.get('path'));
            });
            try {
              await page.route('**/api/workspace/resolve-file-source', async (route) => {
                const response = await route.fetch();
                received({ status: response.status(), body: await response.json() });
                await released;
                await route.fulfill({ response });
              });
              await page.goto(app.url + '/?theme=' + theme + '&quote-case=files');
              await page.waitForFunction(() => window.artifactFixtureReady);
              // Keep an already displayed file even across A -> B -> A.
              await page.evaluate(() => A.wsFile({ p: 'docs/Latest.md', w: 'thread-fixture' }));
              await page.getByText('Latest file', { exact: false }).first().waitFor();
              if (replacement === 'file-tab') {
                await page.evaluate(() => A.wsFile({ p: 'docs/SOP.md', w: 'thread-fixture' }));
                await page.getByText('Clowder AI 开发 SOP', { exact: false }).first().waitFor();
              }
              reads.length = 0;
              const { absolute } = await (await page.request.get(app.url + '/fixture-paths')).json();
              await page.evaluate((path) => {
                window.artifactAbsoluteOpen = A.wsFile({ p: path });
              }, absolute);
              const resolution = await firstResponse;
              assert.equal(resolution.status, 200);
              assert.equal(resolution.body.kind, 'file');
              if (replacement === 'artifact') {
                await page.evaluate(() => {
                  const open = A.fileOpen;
                  A.fileOpen = (args) => (window.artifactLatestOpen = open(args));
                });
                await page
                  .locator('[data-stream] > [data-mid="reply-1"] .artifact-prose button[data-v="docs/Latest.md"]')
                  .click();
                assert.equal(await page.evaluate(() => window.artifactLatestOpen), true);
              } else if (replacement === 'workbench') {
                await page.evaluate(() => A.wsFile({ p: 'docs/Latest.md', w: 'thread-fixture' }));
              } else if (replacement === 'file-tab') {
                await page
                  .locator('[role="tab"] [data-op="show"][data-r="panel"]')
                  .filter({ hasText: 'Latest.md' })
                  .first()
                  .click();
                await page.getByText('Latest file', { exact: false }).first().waitFor();
              } else {
                await page.locator('[data-act="thread"][data-id="other-thread"]').first().click();
                await page.getByText('Conversation B current body', { exact: false }).waitFor();
                if (replacement === 'round-trip') {
                  await page.locator('[data-act="thread"][data-id="pdl-test"]').first().click();
                  await page.locator('[data-mid="reply-1"] .artifact-prose button[data-v="docs/Latest.md"]').waitFor();
                }
              }
              release();
              assert.equal(await page.evaluate(() => window.artifactAbsoluteOpen), false);
              await page.waitForLoadState('networkidle');
              const preview = await page.evaluate(() => ({
                tab: projectFiles[rtCur('panel')].p,
                path: chatPort.data.project.workbench.opened?.file.path,
                content: chatPort.data.project.workbench.opened?.file.content,
              }));
              assert.deepEqual(preview, { tab: 'docs/Latest.md', path: 'docs/Latest.md', content: '# Latest file\n' });
              assert.ok(!reads.includes('docs/SOP.md'), 'expired resolution must not start a file read');
              assert.ok(await page.getByText('Latest file', { exact: false }).first().isVisible());
              console.log(theme, replacement, 'real binding keeps tab, read path and body:', preview);
            } finally {
              release();
              await page.close();
            }
          });
      } finally {
        await browser.close();
        await app.close();
      }
    },
  );

test(
  'a completed file open cannot cancel a later click while its preview tab is appearing',
  { timeout: 60000 },
  async (t) => {
    const app = await startArtifactPreview();
    const browser = await chromium.launch({ headless: true });
    try {
      for (const theme of ['sys:1', 'pkg:test-overlay'])
        await t.test(theme, async () => {
          const page = await browser.newPage();
          let releaseLatest;
          const latestReleased = new Promise((resolve) => {
            releaseLatest = resolve;
          });
          try {
            await page.route('**/api/workspace/chat-references', async (route) => {
              const response = await route.fetch();
              if (route.request().postDataJSON().groups[0].references[0] === 'docs/Latest.md') await latestReleased;
              await route.fulfill({ response });
            });
            await page.goto(app.url + '/?theme=' + theme + '&quote-case=files');
            await page.waitForFunction(() => window.artifactFixtureReady);
            await page.evaluate(() => {
              window.artifactOpenRequests = [];
              const open = A.fileOpen,
                action = chatPort.action;
              A.fileOpen = (args) => {
                const pending = open(args);
                window.artifactOpenRequests.push(pending);
                return pending;
              };
              chatPort.action = async (...args) => {
                const result = await action(...args);
                if (args[0] === 'fileOpen' && args[1].p === 'docs/SOP.md') {
                  // The real Workspace read and host data push have completed. Keep the
                  // action continuation pending until the next real mouse click; RAF is untouched.
                  window.artifactFirstHostDone = true;
                  await new Promise((resolve) => {
                    window.artifactReleaseFirst = resolve;
                  });
                }
                return result;
              };
            });
            const row = page.locator('[data-stream] > [data-mid="reply-1"] .artifact-prose');
            await row.locator('button[data-v="docs/SOP.md"]').click();
            await page.waitForFunction(() => window.artifactFirstHostDone);
            assert.equal(await page.evaluate(() => projectFiles[rtCur('panel')].p), 'docs/SOP.md');
            await row.locator('button[data-v="docs/Latest.md"]').click();
            await page.waitForFunction(() => window.artifactOpenRequests.length === 2);
            await page.evaluate(() => window.artifactReleaseFirst());
            // Allow the first completion and normal browser drawing before delivering the second lookup.
            const first = await page.evaluate(() => window.artifactOpenRequests[0]);
            await page.evaluate(
              () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
            );
            releaseLatest();
            const latest = await page.evaluate(() => window.artifactOpenRequests[1]);
            assert.equal(latest, true);
            assert.equal(first, true); // Already selected and committed before the next click.
            await page.getByText('Latest file', { exact: false }).first().waitFor();
            assert.equal(await page.evaluate(() => projectFiles[rtCur('panel')].p), 'docs/Latest.md');
            console.log(theme, 'host completion / normal paint / later click:', { first, latest });
          } finally {
            releaseLatest();
            await page.close();
          }
        });
    } finally {
      await browser.close();
      await app.close();
    }
  },
);

test(
  'ordinary messages and hold notices share compact artifact links in both themes and open native file preview',
  { timeout: 60000 },
  async () => {
    const app = await startArtifactPreview();
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      for (const theme of ['sys:1', 'pkg:test-overlay'])
        for (const mobile of [false, true]) {
          const page = await browser.newPage({
            viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 850 },
          });
          const errors = [];
          page.on('pageerror', (error) => {
            errors.push(error.message);
            console.error(error.stack);
          });
          page.on('console', (m) => {
            if (m.type() === 'error') console.error(m.text());
          });
          await page.addInitScript(() => {
            if (!sessionStorage.getItem('artifact-sidebar-seeded')) {
              localStorage.setItem('clowder-proto3:sidebar-group-mode', JSON.stringify('project'));
              sessionStorage.setItem('artifact-sidebar-seeded', '1');
            }
          });
          try {
            await page.goto(app.url + '/?theme=' + theme);
            await page.waitForFunction(() => window.artifactFixtureReady, undefined, { timeout: 10000 });
            assert.equal(await page.evaluate(() => VM.cafeNavShell().group), 'project');
            if (mobile) await page.evaluate("A.set({path:'s.tweaks.theme',v:'dark'})");
            const message = page.locator('[data-stream] > [data-mid="hold-notice"]');
            const dock = message.locator('[data-artifact-dock]');
            await dock.waitFor();
            await message.locator('a.artifact-inline--commit').waitFor();
            assert.equal(await page.locator('[data-stream] [data-artifact-dock]').count(), 2);
            assert.equal(await dock.locator('a').count(), 4);
            await page
              .context()
              .route('https://github.com/**', (route) =>
                route.fulfill({ contentType: 'text/html', body: '<p>External artifact destination</p>' }),
              );
            const [popup] = await Promise.all([page.waitForEvent('popup'), dock.locator('a').first().click()]);
            await popup.waitForLoadState();
            assert.equal(popup.url(), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            await popup.close();
            const inline = message.locator('a.artifact-inline--pr');
            assert.equal(await inline.getAttribute('href'), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            const [inlinePopup] = await Promise.all([page.waitForEvent('popup'), inline.click()]);
            await inlinePopup.waitForLoadState();
            assert.equal(inlinePopup.url(), 'https://github.com/acme/app/pull/2131#issuecomment-42');
            await inlinePopup.close();
            const fileInline = message.locator('button.artifact-inline--file');
            assert.equal(await fileInline.evaluate((el) => getComputedStyle(el).userSelect), 'text');
            await page.mouse.move(5, 5);
            assert.equal(await inline.evaluate((el) => getComputedStyle(el).textDecorationLine), 'none');
            assert.equal(await dock.locator('.artifact-segment--issue svg').count(), 1);
            assert.equal(await dock.locator('button').getAttribute('data-v'), 'docs/SOP.md');
            const quote = await page.evaluate(() => {
              const value = document.querySelector('[data-mid="hold-notice"] .artifact-inline--commit');
              const range = document.createRange();
              range.selectNodeContents(value);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              const quote = window.artifactReadSelection();
              selection.removeAllRanges();
              return quote;
            });
            assert.equal(quote.text, 'f4212a2d84adf58e18fdd04968e988bdab586b02');
            assert.equal(quote.renderedOccurrences, 1);
            const start = await message.locator('.artifact-prose').evaluate((prose) => {
              const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
              const first = walker.nextNode();
              const range = document.createRange();
              range.setStart(first, 0);
              range.setEnd(first, 1);
              const rect = range.getBoundingClientRect();
              return { x: rect.x + 0.5, y: rect.y + rect.height / 2 };
            });
            const fileBounds = await fileInline.boundingBox();
            await page.mouse.move(start.x, start.y);
            await page.mouse.down();
            await page.mouse.move(fileBounds.x + fileBounds.width + 1, fileBounds.y + fileBounds.height / 2, {
              steps: 16,
            });
            await page.mouse.up();
            const dragged = await page.evaluate(() => window.artifactReadSelection());
            assert.ok(dragged.text.includes('docs/SOP.md'), dragged.text);
            assert.ok(dragged.text.includes('f4212a2d84adf58e18fdd04968e988bdab586b02'), dragged.text);
            await page.evaluate(() => window.getSelection().removeAllRanges());
            const bounds = await dock.boundingBox();
            assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= (mobile ? 390 : 1280));
            if (process.env.ARTIFACT_SCREENSHOTS) {
              await mkdir(process.env.ARTIFACT_SCREENSHOTS, { recursive: true });
              await page.screenshot({
                path:
                  process.env.ARTIFACT_SCREENSHOTS + '/' + theme.replace(':', '-') + (mobile ? '-mobile' : '') + '.png',
                animations: 'disabled',
              });
            }
            await fileInline.click();
            await page.waitForFunction(() => window.artifactOpenedPath === 'docs/SOP.md');
            await page.getByText('Clowder AI 开发 SOP', { exact: false }).first().waitFor({ timeout: 5000 });
            await page.waitForFunction(() => window.artifactOpenedFiles.length === 1);
            const opened = await page.evaluate(() => window.artifactOpenedFiles);
            assert.equal(await page.evaluate(() => VM.cafeNavShell().group), 'project');
            // Return to the conversation with workbench B selected before testing the second entry.
            await page.reload();
            await page.waitForFunction(() => window.artifactFixtureReady);
            assert.equal(await page.evaluate(() => VM.cafeNavShell().group), 'project');
            assert.equal(
              await page.evaluate(() => localStorage.getItem('clowder-proto3:sidebar-group-mode')),
              JSON.stringify('project'),
            );
            await dock.locator('button').click();
            await page.waitForFunction(() => window.artifactOpenedFiles.length === 1);
            opened.push(...(await page.evaluate(() => window.artifactOpenedFiles)));
            assert.deepEqual(
              opened.map((file) => [file.worktreeId, file.path]),
              [
                ['linked_fixture', 'docs/SOP.md'],
                ['linked_fixture', 'docs/SOP.md'],
              ],
            );
            assert.ok(
              opened.every((file) => file.content.startsWith('# Conversation A\n')),
              JSON.stringify(opened),
            );
            assert.deepEqual(errors, []);
          } finally {
            await page.close();
          }
        }
      for (const theme of ['sys:1', 'pkg:test-overlay']) {
        const page = await browser.newPage();
        try {
          const evidence = [];
          for (const [quoteCase, selector] of [
            ['paths', '.artifact-prose button'],
            ['paragraphs', '.artifact-prose'],
            ['repeated', '.artifact-prose button'],
          ]) {
            await page.goto(app.url + '/?theme=' + theme + '&quote-case=' + quoteCase);
            await page.waitForFunction(() => window.artifactFixtureReady);
            const result = await page.evaluate(async (selector) => {
              const row = document.querySelector('[data-mid="reply-1"]');
              const target = row.querySelector(selector),
                range = document.createRange(),
                selection = window.getSelection();
              range.selectNodeContents(target);
              selection.removeAllRanges();
              selection.addRange(range);
              const quote = window.artifactReadSelection('reply-1');
              selection.removeAllRanges();
              const admission = await window.artifactAdmitQuote(quote);
              return {
                text: quote.text,
                count: quote.renderedOccurrences,
                status: admission.status,
                reason: admission.reason,
              };
            }, selector);
            evidence.push(result);
          }
          console.log(theme, 'quote admission evidence', JSON.stringify(evidence));
          assert.deepEqual(
            evidence.map((item) => [item.count, item.status]),
            [
              [1, 'resolved'],
              [1, 'resolved'],
              [2, 'invalid'],
            ],
          );
          assert.equal(evidence[0].text, 'docs/api/index.md');
          assert.match(evidence[1].text, /First paragraph\s+Second paragraph PR #12/);
          assert.equal(evidence[2].reason, 'ambiguous_quote');
        } finally {
          await page.close();
        }
      }
      for (const theme of ['sys:1', 'pkg:test-overlay']) {
        const page = await browser.newPage();
        try {
          await page.goto(app.url + '/?theme=' + theme + '&repo=none');
          await page.waitForFunction(() => window.artifactFixtureReady);
          const message = page.locator('[data-stream] > [data-mid="hold-notice"]');
          await message.locator('[data-artifact-dock]').waitFor();
          assert.equal(await message.locator('.artifact-inline--commit').count(), 0);
          assert.equal(
            await message
              .locator('.artifact-prose')
              .innerText()
              .then(
                (t) =>
                  t.includes('#2128') && t.includes('#2130') && t.includes('f4212a2d84adf58e18fdd04968e988bdab586b02'),
              ),
            true,
          );
          assert.equal(await message.locator('[data-artifact-dock] a').count(), 1);
          assert.equal(await message.locator('.artifact-prose a').count(), 1);
          assert.equal(
            await message.locator('a.artifact-inline--pr').getAttribute('href'),
            'https://github.com/acme/app/pull/2131#issuecomment-42',
          );
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser?.close();
      await app.close();
    }
  },
);
