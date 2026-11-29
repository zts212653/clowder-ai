import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureRoot = path.join(webRoot, 'test/browser/fixtures');
const origin = 'https://controlled-process-source.test';
const dataPath = process.env.F322_PROCESS_SOURCE_OUTPUT;
const evidence = process.env.F322_PROCESS_SOURCE_EVIDENCE;

test(
  'published Append/compaction reply: default, record, expand, live settlement, reload and five quote comments',
  { timeout: 180000 },
  async () => {
    assert.ok(dataPath, 'run the real route test with F322_PROCESS_SOURCE_OUTPUT first');
    const sample = JSON.parse(readFileSync(dataPath, 'utf8'));
    sample.formatting = JSON.parse(readFileSync(`${dataPath}.formatting.json`, 'utf8'));
    assert.equal(sample.formatting.length, 3);
    assert.equal(sample.sampleKind, 'controlled-claude-append-compaction-v1');
    assert.equal(sample.stored.extra.outputLayout.status, 'available');
    assert.equal(sample.appended.contentBlocks.length, 5);
    if (evidence) mkdirSync(evidence, { recursive: true });
    const previous = process.cwd();
    let browser;
    const requests = [],
      unexpected = [],
      errors = [];
    let mode = 'whole';
    let preferenceSaveStatus;
    try {
      process.chdir(webRoot);
      const built = await build({
        root: webRoot,
        configFile: false,
        logLevel: 'silent',
        esbuild: { jsx: 'automatic' },
        resolve: {
          alias: [
            { find: 'next/navigation', replacement: path.join(fixtureRoot, 'f322-shell-navigation.ts') },
            { find: '@', replacement: path.join(webRoot, 'src') },
          ],
        },
        define: { 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(origin) },
        build: {
          write: false,
          minify: false,
          target: 'esnext',
          rollupOptions: {
            input: path.join(fixtureRoot, 'f322-process-source.tsx'),
            output: { format: 'es', inlineDynamicImports: true },
          },
        },
      });
      const output = built.output;
      const script = output.find((item) => item.type === 'chunk' && item.isEntry).code;
      const css = output
        .filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
        .map((item) => item.source)
        .join('\n');
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.route('**/*', async (route) => {
        const request = route.request(),
          url = new URL(request.url()),
          key = `${request.method()} ${url.pathname}`;
        requests.push(key);
        if (url.origin !== origin) {
          unexpected.push(key);
          return route.abort();
        }
        if (url.pathname === '/')
          return route.fulfill({
            contentType: 'text/html',
            body: '<div id="root"></div><link rel="stylesheet" href="/style.css"><script type="module" src="/app.js"></script>',
          });
        if (url.pathname === '/app.js') return route.fulfill({ contentType: 'application/javascript', body: script });
        if (url.pathname === '/style.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname.startsWith('/avatars/'))
          return route.fulfill({
            contentType: 'image/png',
            body: readFileSync(path.join(webRoot, 'public/avatars/opus.png')),
          });
        let body;
        switch (key) {
          case `GET /api/threads/thread/messages/${sample.stored.id}/generation-messages`:
            body = { messageIds: [sample.appended.id], hasAppendedInputs: true, complete: true };
            break;
          case `GET /api/threads/thread/messages/${sample.formatting[0].stored.id}/generation-messages`:
          case `GET /api/threads/thread/messages/${sample.formatting[1].stored.id}/generation-messages`:
          case `GET /api/threads/thread/messages/${sample.formatting[2].stored.id}/generation-messages`:
            body = { messageIds: [], hasAppendedInputs: false, complete: true };
            break;
          case 'GET /api/controlled-process-source':
            body = sample;
            break;
          case 'GET /api/session':
            body = { userId: 'owner' };
            break;
          case 'GET /api/cats':
            body = {
              cats: [
                {
                  id: 'opus',
                  displayName: '受控布偶猫',
                  breedId: 'ragdoll',
                  avatar: '/avatars/opus.png',
                  color: { primary: '#9B7EBD', secondary: '#eeeeee' },
                  mentionPatterns: ['@opus'],
                  carrier: 'cli',
                  clientId: 'anthropic',
                  defaultModel: 'controlled-fixture',
                },
              ],
            };
            break;
          case 'GET /api/config/process-talk':
            body = { ownerUserId: 'owner', mode };
            break;
          case 'PUT /api/config/process-talk': {
            const input = request.postDataJSON();
            assert.equal(input.expectedOwnerUserId, 'owner');
            assert.ok(['whole', 'record'].includes(input.mode));
            mode = input.mode;
            body = { ownerUserId: 'owner', mode };
            break;
          }
          case 'GET /api/config/env':
            body = {};
            break;
          case 'GET /api/config/env-summary':
            body = { variables: [] };
            break;
          case 'GET /api/config/cat-order':
            body = { catOrder: [] };
            break;
          case 'GET /api/plugin-manager/addressed-targets':
            body = { targets: [], knownTargets: [] };
            break;
          default:
            unexpected.push(key);
            body = { error: 'unexpected controlled request' };
        }
        return route.fulfill({
          status: body.error ? 500 : 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      });
      const reply = page.getByTestId('published-message');
      const shot = async (name) => {
        await page.getByTestId('process-talk-settings').scrollIntoViewIfNeeded();
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        if (evidence)
          await page.screenshot({
            path: path.join(evidence, `${name}-1440.png`),
            fullPage: true,
            animations: 'disabled',
          });
      };
      await page.goto(origin, { waitUntil: 'networkidle' });
      await page.getByTestId('process-talk-whole').waitFor();
      assert.equal(await page.getByTestId('process-talk-whole').isChecked(), true);
      assert.equal(await reply.getByTestId('reply-earlier-toggle').count(), 0);
      assert.ok((await reply.textContent()).includes('先读原始资料🐾。'));
      await shot('default-whole');
      const [saved] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/config/process-talk' && response.request().method() === 'PUT',
        ),
        page.getByTestId('process-talk-record').click(),
      ]);
      preferenceSaveStatus = saved.status();
      assert.equal(preferenceSaveStatus, 200);
      await reply.getByTestId('reply-earlier-toggle').waitFor();
      assert.equal(await page.getByTestId('process-talk-record').isChecked(), true);
      assert.ok((await reply.getByTestId('native-reply-answer').textContent()).includes('继续后的结论'));
      assert.equal(await reply.getByTestId('reply-earlier-text').count(), 0);
      await reply.getByTestId('reply-earlier-toggle').click();
      assert.ok((await reply.getByTestId('reply-earlier-text').textContent()).includes('先读原始资料🐾。'));
      await shot('record-expanded');
      const quotes = reply.locator(`[data-appended-input-id="${sample.appended.id}"]`);
      assert.ok((await quotes.textContent()).includes('批注：这是用户批注1'));
      assert.ok(!(await quotes.textContent()).includes('无文字内容'));
      await quotes.locator('button').first().click();
      assert.equal(await quotes.getAttribute('data-expanded'), 'true');
      assert.ok((await quotes.textContent()).includes('批注：这是用户批注5'));
      assert.ok((await quotes.textContent()).includes('引用：被引用的原话5'));
      await shot('five-comments');
      await quotes.getByRole('button', { name: '跳到原文', exact: true }).click();
      await page.locator(`[data-message-id="${sample.appended.id}"][data-message-jump-focus="true"]`).waitFor();
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await page.getByTestId('process-talk-record').isChecked(), true);
      await reply.getByTestId('reply-earlier-toggle').waitFor();
      assert.equal(await reply.getByTestId('reply-earlier-text').count(), 0);
      await shot('record-reloaded');
      await page.goto(`${origin}/?live=1`, { waitUntil: 'networkidle' });
      assert.equal(await reply.getByTestId('reply-earlier-toggle').count(), 0, 'unsettled turn keeps whole text');
      await page.getByTestId('publish-result').click();
      await reply.getByTestId('reply-earlier-toggle').waitFor();
      await shot('live-to-formal');
      await page.evaluate(() => localStorage.setItem('cat-cafe:shell-presentation', 'classic'));
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await reply.getByTestId('reply-earlier-toggle').count(), 0, 'classic keeps whole text');
      assert.ok((await reply.textContent()).includes('先读原始资料🐾。'));
      await page.evaluate(() => localStorage.setItem('cat-cafe:shell-presentation', 'v2'));
      for (const [index, scenario] of sample.formatting.entries()) {
        await page.goto(`${origin}/?format=${index}`, { waitUntil: 'networkidle' });
        if (scenario.kind === 'literal-summary-code') {
          assert.ok(scenario.stored.content.startsWith('    const safe = 1;\n    const value = safe;'));
          await reply.getByTestId('reply-earlier-toggle').click();
          const code = reply.locator('pre code');
          await code.waitFor();
          assert.equal((await code.textContent()).trimEnd(), 'const safe = 1;\nconst value = safe;');
          await shot('literal-summary-code');
        } else if (scenario.kind === 'authored-heading') {
          await reply.getByRole('heading', { name: '核对结果', exact: true }).waitFor();
          assert.equal(await reply.locator('pre').count(), 0, 'the ordinary heading is not indented code');
          await shot('ordinary-authored-heading');
        } else {
          assert.equal(scenario.stored.content, '先核实。\n\n继续分析。\n\n结论。');
          await reply.getByTestId('reply-earlier-toggle').waitFor();
          assert.equal(await reply.getByTestId('reply-earlier-text').count(), 0);
          const answer = reply.locator('[data-reply-output-kind="answer"]');
          assert.equal(await answer.count(), 1);
          assert.equal((await answer.textContent()).trim(), '结论。');
          await shot('separator-only-record');
          await reply.getByTestId('reply-earlier-toggle').click();
          assert.ok((await reply.getByTestId('reply-earlier-text').textContent()).includes('先核实。'));
          assert.ok((await reply.getByTestId('reply-earlier-text').textContent()).includes('继续分析。'));
        }
      }
      assert.deepEqual(unexpected, []);
      assert.deepEqual(errors, []);
    } finally {
      if (evidence)
        writeFileSync(
          path.join(evidence, 'result.json'),
          JSON.stringify(
            {
              sampleKind: sample.sampleKind,
              sourceLayout: sample.stored.extra.outputLayout,
              mode,
              preferenceSaveStatus,
              requests,
              unexpected,
              errors,
            },
            null,
            2,
          ),
        );
      await browser?.close();
      process.chdir(previous);
    }
  },
);
