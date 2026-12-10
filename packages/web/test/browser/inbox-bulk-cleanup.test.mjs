import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { findFreePort, stopServer, waitForPage } from './_harness.mjs';
import { CURRENT_THREAD, createChatProofApi } from './fixtures/f322-chat-real-page-data.mjs';
import { createNextDevTestEnvironment } from './next-dev-test-environment.mjs';

const web = fileURLToPath(new URL('../..', import.meta.url));

test(
  'inbox cleanup confirms, continues past errors, retries failures and approves the displayed taste',
  { timeout: 240_000 },
  async () => {
    const { listPackages, readPackage, themeRoots } = await import(
      '../../../api/src/domains/console-themes/packages.ts'
    );
    const evidence =
      process.env.INBOX_BULK_EVIDENCE_DIR ?? path.join(os.tmpdir(), 'cat-cafe-evidence', `inbox-bulk-${Date.now()}`);
    await mkdir(evidence, { recursive: true });
    const env = await createNextDevTestEnvironment('inbox-bulk');
    const port = await findFreePort(),
      origin = `http://127.0.0.1:${port}`,
      output = [];
    const server = spawn(
      process.execPath,
      [path.join(web, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)],
      { cwd: web, env: env.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    for (const stream of [server.stdout, server.stderr]) stream.on('data', (c) => output.push(c.toString()));
    let browser, page, diagnostic;
    try {
      const roots = themeRoots(path.join(env.distDirPath, 'isolated-themes'), path.join(web, 'public/pdl/themes'));
      const packages = await listPackages(roots),
        theme = await readPackage(roots, 'default');
      await waitForPage(`${origin}/thread/${CURRENT_THREAD}`, server, output, { timeoutMs: 180000 });
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
      const now = Date.now(),
        fixture = createChatProofApi(now, false, true),
        posts = [],
        errors = [],
        requests = [];
      const states = new Map([
        ['taste', 'pending'],
        ['profile', 'pending'],
      ]);
      let mention = true,
        tasteAttempts = 0,
        approveGate;
      diagnostic = () => ({ posts, errors, requests, states: [...states], mention });
      const items = [
        ['taste', 'F221', true, 'Taste proposal'],
        ['profile', 'F231', false, 'Profile update'],
      ].map(([id, feature, inline, title]) => ({
        proposalId: id,
        sourceFeatureId: feature,
        ownerUserId: 'owner-proof',
        summary: title,
        requesterCatId: 'codex-astra',
        resolution: 'open',
        inlineApprovable: inline,
        createdAt: now - 8 * 86400000,
        expiresAt: now - 86400000,
        materialization: { state: 'not_started' },
        detail:
          feature === 'F221'
            ? { decisionDigest: 'displayed-digest' }
            : { targetPath: 'primer.md', rationale: 'Synthetic update' },
        navigation: {
          state: 'anchored',
          originRef: { kind: 'message', threadId: CURRENT_THREAD, messageId: 'origin' },
          approvalCardRef: { threadId: CURRENT_THREAD, messageId: `${id}-mid` },
        },
      }));
      const decisions = () => [
        ...items
          .filter((i) => states.get(i.proposalId) === 'pending')
          .map((i) => ({
            decisionRef: `approval:${i.proposalId}`,
            kind: 'approval',
            summary: i.summary,
            approval: i,
            linkedNeedsMe: [],
          })),
        ...(mention
          ? [
              {
                decisionRef: 'mention:one',
                kind: 'mention',
                summary: 'Please read the fixture',
                userMention: {
                  threadId: CURRENT_THREAD,
                  messageId: 'fixture-mention',
                  expectedRevision: 7,
                  content: 'Please read the fixture',
                  catId: 'codex-astra',
                  timestamp: now,
                },
              },
            ]
          : []),
      ];
      await context.route('**/*', async (route) => {
        const request = route.request(),
          url = new URL(request.url());
        if (
          ![
            origin,
            env.env.NEXT_PUBLIC_API_URL,
            env.env.NEXT_PUBLIC_API_URL.replace('127.0.0.1', 'localhost'),
          ].includes(url.origin)
        )
          return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        requests.push({ path: url.pathname, method: request.method() });
        const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
        const json = (body, status = 200) => route.fulfill({ status, headers, json: body });
        if (request.method() === 'OPTIONS')
          return route.fulfill({
            status: 204,
            headers: {
              ...headers,
              'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
              'access-control-allow-methods': 'GET,POST',
            },
          });
        if (url.pathname === '/api/config/console-themes') return json({ themes: { active: 'sys:1', customs: [] } });
        if (url.pathname === '/api/console-themes/packages') return json({ packages });
        if (url.pathname === '/api/console-themes/packages/default') return json(theme);
        if (url.pathname === '/api/concierge/work/decisions') {
          const rows = url.searchParams.get('mentionPeriod') === 'handled' ? [] : decisions();
          return json({
            version: 1,
            identity: { ownerUserId: 'owner-proof' },
            scope: 'owner_all_projects',
            status: 'available',
            observedAt: now,
            sources: {
              approvals: { status: 'available', exhaustiveness: 'complete' },
              needsMe: { status: 'available', exhaustiveness: 'complete' },
              structuredChoices: { status: 'available', exhaustiveness: 'complete' },
            },
            attentionCount: rows.length,
            totalCount: rows.length,
            items: rows,
            page: { offset: 0, limit: 20, hasMore: false },
            consistency: { state: 'verified', reasons: [] },
          });
        }
        if (url.pathname === '/api/approval-hub/pending')
          return json({
            items: items.filter((i) => states.get(i.proposalId) === 'pending'),
            count: items.filter((i) => states.get(i.proposalId) === 'pending').length,
          });
        if (url.pathname === '/api/concierge/work/mentions/handle' && request.method() === 'POST') {
          const body = request.postDataJSON();
          assert.deepEqual(body.requests, [
            { threadId: CURRENT_THREAD, messageId: 'fixture-mention', expectedRevision: 7 },
          ]);
          posts.push({ path: url.pathname, body });
          mention = false;
          return json({ undoId: 'fixture-undo', remaining: 1 });
        }
        const match = url.pathname.match(
          /^\/api\/(taste-proposals|profile-updates)\/(taste(?:-approved)?|profile)\/(reject|approve)$/,
        );
        if (match && request.method() === 'POST') {
          const id = match[2];
          posts.push({ path: url.pathname, body: request.postData() ? request.postDataJSON() : null });
          if (id === 'taste' && ++tasteAttempts === 1) return json({ error: 'Synthetic source failure' }, 500);
          if (id === 'taste-approved') await approveGate;
          states.set(id, match[3] === 'reject' ? 'rejected' : 'approved');
          return json({ proposalId: id, status: states.get(id) });
        }
        const response = fixture.respond(request, url) ?? { status: 404, body: '{}' };
        return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
      });
      page = await context.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#stream').waitFor({ timeout: 120000 });
      await page.screenshot({ path: path.join(evidence, 'initial.png'), fullPage: true });
      await writeFile(path.join(evidence, 'initial.html'), await page.content());
      await page.locator('[data-entry="inbox"]').first().click();
      const inbox = page.locator('.cafe-inbox');
      await inbox.waitFor();
      await inbox.locator('[data-act="cafeIbBulkToggle"]').click();
      await inbox.locator('[data-act="cafeIbBulkPick"][data-kind="all"]').click();
      assert.equal(await inbox.getByRole('checkbox').count(), 3);
      assert.equal(await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="accept"]').isDisabled(), true);
      assert.equal(posts.length, 0);
      const openApprovalRecords = async () => {
        await inbox.locator('[data-act="menu"]').first().click();
        await page.getByText(/^(审批记录|Approval records)$/).click();
      };
      await openApprovalRecords();
      assert.equal(await inbox.locator('[data-act="cafeIbBulkPick"]').count(), 0);
      assert.equal(await inbox.getByRole('checkbox').count(), 2);
      assert.equal(await inbox.locator('[aria-checked="true"]').count(), 0);
      await inbox.getByRole('checkbox').nth(1).click();
      assert.equal(await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="accept"]').isDisabled(), true);
      await inbox.locator('[data-path="cs.ib.apTab"][data-v="history"]').click();
      assert.equal(await inbox.getByRole('checkbox').count(), 0);
      assert.equal(await inbox.locator('[data-act="cafeIbBulkPick"]').count(), 0);
      assert.equal(posts.length, 0);
      await inbox.locator('[data-act="set"][data-path="cs.ib.view"][data-v="main"]').click();
      await inbox.locator('[data-act="cafeIbBulkToggle"]').click();
      await inbox.locator('[data-act="cafeIbBulkPick"][data-kind="all"]').click();
      await page.screenshot({ path: path.join(evidence, 'selected-desktop.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 1000 });
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(evidence, 'selected-mobile.png'), fullPage: true });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="reject"]').click();
      await page.locator('form[data-form="cafeModal"]').waitFor();
      assert.equal(posts.length, 0);
      await page.screenshot({ path: path.join(evidence, 'confirm.png'), fullPage: true });
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await inbox.getByText(/已处理 2 项 · 失败 1 项|2 processed · 1 failed/).waitFor({ timeout: 20000 });
      assert.deepEqual(
        posts.map((p) => p.path),
        [
          '/api/taste-proposals/taste/reject',
          '/api/profile-updates/profile/reject',
          '/api/concierge/work/mentions/handle',
        ],
      );
      assert.match(await inbox.innerText(), /Synthetic source failure/);
      await page.screenshot({ path: path.join(evidence, 'partial-result.png'), fullPage: true });
      await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-retry="true"]').click();
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await inbox.getByText(/已处理 1 项 · 失败 0 项|1 processed · 0 failed/).waitFor({ timeout: 20000 });
      await page.waitForFunction(
        () => document.querySelector('.cafe-inbox [data-act="cafeIbBulkPick"]')?.disabled === false,
      );
      assert.equal(posts.length, 4);
      assert.equal(posts[3].path, '/api/taste-proposals/taste/reject');
      await page.screenshot({ path: path.join(evidence, 'finished-desktop.png'), fullPage: true });
      items.push({
        ...items[0],
        proposalId: 'taste-approved',
        summary: 'Second taste approval',
        navigation: {
          ...items[0].navigation,
          approvalCardRef: { threadId: CURRENT_THREAD, messageId: 'taste-approved-mid' },
        },
      });
      states.set('taste-approved', 'pending');
      await page.evaluate(() =>
        window.dispatchEvent(
          new CustomEvent('cat-cafe:proposal-created', {
            detail: { producerId: 'F221', proposalId: 'taste-approved' },
          }),
        ),
      );
      await inbox.locator('[data-act="set"][data-path="cs.ib.time"][data-v="today"]').click();
      await inbox.getByText('Second taste approval', { exact: false }).waitFor();
      await inbox.locator('[data-act="cafeIbBulkPick"][data-kind="taste"]').click();
      assert.equal(await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="accept"]').isDisabled(), false);
      await openApprovalRecords();
      await inbox.locator('[data-path="cs.ib.apTab"][data-v="pending"]').click();
      assert.equal(await inbox.locator('[data-act="cafeIbBulkPick"]').count(), 0);
      assert.equal(await inbox.getByRole('checkbox').count(), 1);
      await inbox.getByRole('checkbox').click();
      await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="accept"]').click();
      let releaseApprove = () => {};
      approveGate = new Promise((resolve) => {
        releaseApprove = resolve;
      });
      const requested = page.waitForRequest((r) => r.url().endsWith('/api/taste-proposals/taste-approved/approve'));
      const approved = page.waitForResponse(
        (r) => r.url().endsWith('/api/taste-proposals/taste-approved/approve') && r.status() === 200,
      );
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await requested;
      assert.equal(await inbox.getByRole('checkbox').count(), 0);
      releaseApprove();
      await approved;
      await inbox.getByRole('checkbox').waitFor({ state: 'detached' });
      await inbox.getByText(/已处理 1 项 · 失败 0 项|1 processed · 0 failed/).waitFor();
      const subpageText = await inbox.innerText();
      assert.ok(subpageText.search(/审批记录|Approval records/) < subpageText.search(/已处理 1 项|1 processed/));
      await page.screenshot({ path: path.join(evidence, 'approval-records-result.png'), fullPage: true });
      assert.equal(posts.length, 5);
      assert.deepEqual(posts[4], {
        path: '/api/taste-proposals/taste-approved/approve',
        body: { decisionDigest: 'displayed-digest' },
      });
      await inbox.locator('[data-act="set"][data-path="cs.ib.view"][data-v="main"]').click();
      const layouts = [];
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.evaluate((theme) => A.set({ path: 's.tweaks.theme', v: theme }), width === 390 ? 'dark' : 'light');
        await page.waitForTimeout(250);
        const layout = await inbox.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            width: innerWidth,
            left: r.left,
            right: r.right,
            scroll: el.scrollWidth,
            client: el.clientWidth,
            theme: document.documentElement.dataset.theme,
          };
        });
        assert.ok(layout.left >= 0 && layout.right <= width && layout.scroll <= layout.client);
        assert.equal(layout.theme, width === 390 ? 'dark' : 'light');
        layouts.push(layout);
        await page.screenshot({ path: path.join(evidence, `finished-${width}.png`), fullPage: true });
      }
      await writeFile(path.join(evidence, 'after.html'), await page.content());
      assert.deepEqual(errors, []);
      await writeFile(
        path.join(evidence, 'receipt.json'),
        JSON.stringify(
          {
            status: 'passed',
            origin,
            posts,
            errors,
            layouts,
            subpage: {
              selectionScoped: true,
              profileApprovalBlocked: true,
              busySelectionFrozen: true,
              receiptBelowHeading: true,
            },
            source: 'real Next default theme, controlled authenticated HTTP fixtures; no production API',
          },
          null,
          2,
        ) + '\n',
      );
      console.log(JSON.stringify({ status: 'passed', evidence, posts: posts.length, layouts }));
      await context.close();
    } catch (error) {
      if (page) {
        await writeFile(path.join(evidence, 'failed.html'), await page.content());
        await page.screenshot({ path: path.join(evidence, 'failed.png'), fullPage: true });
        const state = await page
          .evaluate(() => ({
            cs: typeof CS === 'object' ? CS.ib : null,
            model: typeof VM === 'object' ? VM.cafeInbox() : null,
          }))
          .catch((e) => ({ error: String(e) }));
        await writeFile(
          path.join(evidence, 'failure-state.json'),
          JSON.stringify({ ...diagnostic?.(), state }, null, 2),
        );
      }
      await writeFile(path.join(evidence, 'failure.log'), String(error.stack) + '\n' + output.join('').slice(-7000));
      throw error;
    } finally {
      await browser?.close();
      await stopServer(server);
      await env.cleanup();
    }
  },
);
