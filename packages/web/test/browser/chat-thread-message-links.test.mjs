import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createThreadLinkFixture } from './chat-thread-message-links.fixture.mjs';
import { availablePort, stopChild, waitForHttp } from './f290-runtime-journey.harness.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));
const tree = path.resolve(web, '../..');
const evidence = process.env.F322_THREAD_LINK_EVIDENCE ?? (await mkdtemp(path.join(tmpdir(), 'f322-thread-links-')));
const automaticPostEndpoints = new Set(['/api/routing/preview', '/api/works/command', '/api/diagnostics/connection']);
const isExpectedFixtureAttempt = ({ method, path }) =>
  method === 'POST' && (/^\/api\/threads\/[^/]+\/read\/latest$/.test(path) || automaticPostEndpoints.has(path));

async function verifyWidgetSources({ open, base, fixture, chatPath, assertArrived, results }) {
  for (const [presentation, sourceKind, target, width, shell] of [
    ['workspace', 'same', fixture.sameTarget, 390, 'classic'],
    ['workspace', 'cross', fixture.crossTarget, 390, 'classic'],
    ['workspace', 'same', fixture.sameTarget, 1440, 'classic'],
    ['workspace', 'cross', fixture.crossTarget, 1440, 'classic'],
    ['workspace', 'same', fixture.sameTarget, 390, 'v2'],
    ['workspace', 'cross', fixture.crossTarget, 390, 'v2'],
    ['chat', 'same', fixture.sameTarget, 1440, 'v2'],
    ['chat', 'cross', fixture.crossTarget, 1440, 'v2'],
    ['workspace', 'same', fixture.sameTarget, 1440, 'v2'],
    ['workspace', 'cross', fixture.crossTarget, 1440, 'v2'],
  ]) {
    const name = `widget-${shell}-${presentation}-${sourceKind}-${width}`;
    const { page, context } = await open(width, shell);
    try {
      await page.goto(`${base}${chatPath(fixture.source.id)}`);
      const message = page.locator(`[data-message-id="${fixture.widgetMessage.id}"]`).first();
      await message.waitFor();
      let host = message.locator('[data-html-widget="source-widget"]');
      if (presentation === 'workspace') {
        await message.getByTestId('chat-work-open').click();
        host = page.locator('[data-artifact-widget-frame]').last();
      }
      const frame = host.frameLocator('iframe');
      assert.equal(await host.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
      await frame.locator(`[data-source="${sourceKind}"]`).click();
      const confirmation = host.locator('[data-widget-navigation]');
      await confirmation.waitFor();
      assert.equal(new URL(page.url()).pathname, chatPath(fixture.source.id));
      assert.equal(context.pages().length, 1, 'the sandbox request must not open a window');
      const source = host.getByRole('link', { name: '打开原消息', exact: true });
      assert.equal(await source.getAttribute('target'), null);
      await page.screenshot({
        path: path.join(evidence, `${name}-confirm.png`),
        animations: 'disabled',
      });
      await source.click();
      await assertArrived(page, target);
      assert.equal(context.pages().length, 1, 'host confirmation navigates the existing window');
      assert.equal(await page.locator('[data-widget-navigation]').count(), 0, 'confirmation is consumed');
      await page.screenshot({
        path: path.join(evidence, `${name}-arrived.png`),
        animations: 'disabled',
      });
      results.push({ name, target: target.id, arrived: true, unobscured: true, pages: 1 });
    } catch (error) {
      await page.screenshot({ path: path.join(evidence, `${name}-failed.png`) });
      throw error;
    } finally {
      await context.close();
    }
  }
}

test(
  'actual Next chat message links reach exact older sources through the existing reading owner',
  { timeout: 240000 },
  async (t) => {
    await mkdir(evidence, { recursive: true });
    const fixture = await createThreadLinkFixture();
    let environment, server, browser, copiedCrossHref, copiedLobbyHref;
    const errors = [],
      results = [],
      fileReads = [];
    t.after(async () => {
      const cleanup = [];
      for (const close of [
        () => browser?.close(),
        () => server && stopChild(server),
        () => fixture.close(),
        () => environment?.cleanup(),
      ]) {
        try {
          await close();
          cleanup.push({ status: 'fulfilled' });
        } catch (error) {
          cleanup.push({ status: 'rejected', reason: String(error) });
        }
      }
      await writeFile(
        path.join(evidence, 'proof.json'),
        JSON.stringify(
          {
            sampleKind: 'controlled-native-thread-message-links-v1',
            results,
            errors,
            fileReads,
            reads: fixture.reads,
            attempts: fixture.attempts,
            cleanup,
          },
          null,
          2,
        ),
      );
      assert.ok(cleanup.every((r) => r.status === 'fulfilled'));
    });
    const port = await availablePort();
    environment = await createNextDevTestEnvironment('thread-message-links', {
      NEXT_PUBLIC_API_URL: `http://127.0.0.1:${fixture.apiPort}`,
      API_SERVER_PORT: String(fixture.apiPort),
      FRONTEND_PORT: String(port),
    });
    server = spawn(
      process.execPath,
      [
        path.join(web, 'scripts/sync-vendor-assets.mjs'),
        '--watch',
        '--',
        path.join(tree, 'node_modules/next/dist/bin/next'),
        'dev',
        '-H',
        '127.0.0.1',
        '-p',
        String(port),
      ],
      { cwd: web, env: environment.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    for (const stream of [server.stdout, server.stderr])
      stream.on('data', (data) => void writeFile(path.join(evidence, 'web.log'), data, { flag: 'a' }));
    const base = `http://127.0.0.1:${port}`;
    await waitForHttp(`${base}/thread/${fixture.source.id}`, server);
    browser = await chromium.launch({ headless: true });
    async function open(width, shell = 'v2') {
      // PWA is disabled by the isolated dev environment. Playwright's service-worker
      // blocker injects a navigator.serviceWorker read into opaque widget frames.
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      await context.addInitScript(
        ({ shell }) => {
          if (window.top !== window) return;
          localStorage.setItem('cat-cafe:shell-presentation', shell);
          localStorage.setItem('cat-cafe:shell-language', 'zh');
          localStorage.setItem('theme', 'light');
        },
        { shell },
      );
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (request) => {
        if (/\/api\/workspace\/(chat-references|resolve-document-link)/.test(request.url()))
          fileReads.push(request.url());
      });
      return { page, context };
    }
    const chatPath = (threadId) => `/thread/${threadId}`;
    async function assertArrived(page, target, expectedPath = chatPath(target.threadId)) {
      const row = page.locator(`[data-message-id="${target.id}"]`).first();
      await row.waitFor({ state: 'visible' });
      await page.waitForFunction((id) => {
        const row = document.querySelector(`[data-message-id="${id}"]`);
        const port = row?.closest('[data-chat-container]');
        if (!row || !port) return false;
        const r = row.getBoundingClientRect(),
          p = port.getBoundingClientRect();
        return r.top >= p.top - 1 && r.top < p.bottom - 20;
      }, target.id);
      // A scrolled DOM row can still sit behind a full-window Workspace. Require
      // the painted reading surface at this point to belong to the actual source.
      await page.waitForFunction((id) => {
        const row = document.querySelector(`[data-message-id="${id}"]`);
        const port = row?.closest('[data-chat-container]');
        if (!row || !port) return false;
        const r = row.getBoundingClientRect();
        const p = port.getBoundingClientRect();
        const left = Math.max(r.left, p.left, 0);
        const right = Math.min(r.right, p.right, innerWidth);
        const top = Math.max(r.top, p.top, 0);
        const bottom = Math.min(r.bottom, p.bottom, innerHeight);
        if (right <= left || bottom <= top) return false;
        const painted = document.elementFromPoint((left + right) / 2, Math.min(top + 12, (top + bottom) / 2));
        return painted !== null && row.contains(painted);
      }, target.id);
      assert.ok((await row.innerText()).includes(target.content));
      assert.equal(new URL(page.url()).pathname, expectedPath);
      return row;
    }
    await verifyWidgetSources({ open, base, fixture, chatPath, assertArrived, results });
    for (const [name, width, label, target, origin, originMessage] of [
      ['same', 1440, '同对话原话', fixture.sameTarget, fixture.source, fixture.link],
      ['cross', 390, '跨对话原话', fixture.crossTarget, fixture.source, fixture.link],
      ['lobby-cross', 1440, '大厅原话', fixture.lobbyTarget, fixture.source, fixture.link],
      ['lobby-watcher', 390, '原话', fixture.lobbyTarget, fixture.lobby, fixture.watcher],
    ]) {
      const { page, context } = await open(width);
      try {
        const begin = fixture.reads.length;
        await page.goto(`${base}${chatPath(origin.id)}`);
        const message = page.locator(`[data-message-id="${originMessage.id}"]`).first();
        const link = message.getByRole('link', { name: label, exact: true });
        await link.waitFor();
        if (name === 'cross') {
          copiedCrossHref = await link.getAttribute('href');
          assert.equal(copiedCrossHref, `/thread/${fixture.other.id}?message=${fixture.crossTarget.id}`);
        }
        if (name === 'lobby-watcher') {
          copiedLobbyHref = await link.getAttribute('href');
          assert.equal(copiedLobbyHref, `/thread/default?message=${fixture.lobbyTarget.id}`);
        }
        assert.equal(
          await page.locator(`[data-message-id="${target.id}"]`).count(),
          0,
          'target starts outside the loaded page',
        );
        await page.screenshot({ path: path.join(evidence, `${name}-before-${width}.png`), animations: 'disabled' });
        await link.click();
        await assertArrived(page, target);
        assert.ok(
          fixture.reads.slice(begin).some((read) => read.url.includes('before=') && read.ids.includes(target.id)),
          'real history GET paginates to the exact older target',
        );
        await page.screenshot({ path: path.join(evidence, `${name}-arrived-${width}.png`), animations: 'disabled' });
        await page.reload();
        await assertArrived(page, target);
        if (name === 'lobby-cross') {
          await page.getByTestId('settings-button').click();
          await page.waitForURL((url) => url.pathname.startsWith('/settings'));
          await page.getByTestId('world-cafe').click();
          await page.waitForURL((url) => url.pathname === '/thread/default');
          await assertArrived(page, target);
          results.push({ name: 'lobby-settings-cafe-return', target: target.id, returned: true });
          await page.screenshot({
            path: path.join(evidence, 'lobby-settings-return-1440.png'),
            animations: 'disabled',
          });
        }
        if (name === 'cross') {
          await page.goBack();
          await message.getByRole('link', { name: label, exact: true }).waitFor();
          assert.equal(new URL(page.url()).pathname, `/thread/${fixture.source.id}`);
        }
        results.push({
          name,
          width,
          target: target.id,
          arrived: true,
          reload: true,
          back: name === 'cross',
        });
      } finally {
        await context.close();
      }
    }
    // A copied/native new-tab href uses useTeleport's existing cold-URL reader.
    for (const [name, copiedHref, target] of [
      ['cold-url', copiedCrossHref, fixture.crossTarget],
      ['cold-lobby', copiedLobbyHref, fixture.lobbyTarget],
    ]) {
      const { page, context } = await open(1440);
      try {
        assert.ok(copiedHref, 'cold navigation uses the actual rendered href from the message');
        await page.goto(`${base}${copiedHref}`);
        await assertArrived(page, target, new URL(copiedHref, base).pathname);
        assert.equal(new URL(page.url()).search, '');
        results.push({ name, target: target.id, arrived: true });
        await page.screenshot({ path: path.join(evidence, `${name}-arrived-1440.png`), animations: 'disabled' });
      } finally {
        await context.close();
      }
    }
    // Opening a default source must not turn the ordinary root entry into the old lobby.
    const rootEntry = await open(1440);
    try {
      await rootEntry.page.goto(`${base}/thread/${fixture.source.id}`);
      const plainDefault = rootEntry.page
        .locator(`[data-message-id="${fixture.link.id}"]`)
        .getByRole('link', { name: '新对话入口', exact: true });
      await plainDefault.waitFor();
      assert.equal(await plainDefault.getAttribute('href'), '/');
      await plainDefault.click();
      await rootEntry.page.getByTestId('new-conversation-page').waitFor();
      assert.equal(new URL(rootEntry.page.url()).pathname, '/');
      assert.equal(await rootEntry.page.locator('[data-chat-container]').count(), 0);
      results.push({ name: 'root-new-conversation', unchanged: true });
    } finally {
      await rootEntry.context.close();
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(fileReads, [], 'app sources never enter Workspace file resolution');
    assert.ok(
      fixture.attempts.every(isExpectedFixtureAttempt),
      'only fixed Work version reads and known automatic read/preview/connection-diagnostic attempts',
    );
  },
);
