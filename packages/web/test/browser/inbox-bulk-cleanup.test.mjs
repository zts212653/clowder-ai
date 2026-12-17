import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
    const { installPackage, listPackages, readPackage, themeRoots } = await import(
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
      // Run the same long-list checks against the published DSH package when supplied by the theme checkout.
      const dshZip = process.env.INBOX_DSH_THEME_ZIP;
      if (dshZip) await installPackage(roots, await readFile(dshZip));
      const dsh = dshZip ? await readPackage(roots, 'dsh-system') : null;
      const packages = await listPackages(roots),
        theme = await readPackage(roots, 'default');
      // An imported package that retains the published message-id/legacy-action contract and has no inline receipts.
      const legacyInboxView = structuredClone(theme.pdl.views['cafe.inbox']);
      legacyInboxView.blocks = legacyInboxView.blocks.filter((block) => block.id !== 'cafe.inbox.bulkResults');
      const legacyRow = structuredClone(theme.pdl.rows['inbox.item']);
      legacyRow.lead.find((lead) => lead.control?.type === 'check').control.args.id = '@id';
      const legacyActions = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.act === 'modal' && node.args?.v === 'ibBulk' && node.args.res) {
          node.act = 'cafeIbBatch';
          node.args = { res: node.args.res };
        }
        Object.values(node).forEach((value) => {
          if (Array.isArray(value)) value.forEach(legacyActions);
          else legacyActions(value);
        });
      };
      legacyActions(legacyInboxView);
      const legacyTheme = {
        id: 'legacy-inbox',
        name: 'Legacy inbox fixture',
        version: '1.0.0',
        contractVersion: theme.contractVersion,
        uses: [],
        pdl: {
          frags: theme.pdl.frags,
          views: { 'cafe.inbox': legacyInboxView },
          rows: { 'inbox.item': legacyRow },
        },
        components: {},
        i18n: {},
        assets: {},
      };
      let activeTheme = 'sys:1';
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
      const ignored = new Set();
      const undoId = '33cabc60-287a-460f-a442-6ca471dd4db3';
      let revisionOffset = 0,
        staleFirst = false,
        tasteAttempts = 0,
        approveGate,
        undoReceipt = null,
        hideFailed = false,
        legacyAttempts = 0;
      diagnostic = () => ({ posts, errors, requests, states: [...states], ignored: [...ignored] });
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
          .filter((i) => states.get(i.proposalId) === 'pending' && !(hideFailed && i.proposalId === 'taste'))
          .map((i) => ({
            decisionRef: `approval:${i.proposalId}`,
            kind: 'approval',
            summary: i.summary,
            approval: Object.fromEntries(Object.entries(i).filter(([key]) => key !== 'ownerUserId')),
            linkedNeedsMe: [],
          })),
        ...[
          {
            decisionRef: 'mention:one',
            kind: 'mention',
            summary: 'Please read the fixture',
            userMention: {
              threadId: CURRENT_THREAD,
              messageId: 'fixture-mention',
              expectedRevision: 7 + revisionOffset,
              content: 'Please read the fixture',
              catId: 'codex-astra',
              timestamp: now,
            },
          },
          {
            decisionRef: 'mention:two',
            kind: 'mention',
            summary: 'Second fixture mention',
            userMention: {
              threadId: 'composer-proof-1',
              messageId: 'fixture-mention-two',
              expectedRevision: 9 + revisionOffset,
              content: 'Second fixture mention',
              catId: 'codex-astra',
              timestamp: now,
            },
          },
        ].filter((row) => !ignored.has(row.userMention.messageId)),
      ];
      const routeRequests = async (route) => {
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
        if (url.pathname === '/api/config/console-themes')
          return json({ themes: { active: activeTheme, customs: [] } });
        if (url.pathname === '/api/console-themes/packages')
          return json({
            packages: [
              ...packages,
              {
                id: legacyTheme.id,
                name: legacyTheme.name,
                version: legacyTheme.version,
                contractVersion: legacyTheme.contractVersion,
              },
            ],
          });
        if (url.pathname === '/api/console-themes/packages/legacy-inbox') return json(legacyTheme);
        if (url.pathname === '/api/console-themes/packages/dsh-system' && dsh) return json(dsh);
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
        if (url.pathname === '/api/concierge/work/mentions/last-handling') return json({ receipt: undoReceipt });
        if (url.pathname === '/api/concierge/work/mentions/undo' && request.method() === 'POST') {
          const body = request.postDataJSON();
          assert.equal(body.undoId, undoReceipt?.undoId);
          assert.equal(undoReceipt.remaining, 2);
          posts.push({ path: url.pathname, body });
          ignored.clear();
          revisionOffset += 2;
          undoReceipt = null;
          return json({ restored: 2 });
        }
        if (url.pathname === '/api/concierge/work/mentions/handle' && request.method() === 'POST') {
          const body = request.postDataJSON();
          posts.push({ path: url.pathname, body });
          // The real writer validates the whole snapshot, including thread uniqueness, before writing.
          const refs = body.requests;
          const pending = decisions().flatMap((row) => (row.userMention ? [row.userMention] : []));
          if (
            new Set(refs.map((ref) => ref.threadId)).size !== refs.length ||
            refs.some((ref) => {
              const row = pending.find((m) => m.threadId === ref.threadId && m.messageId === ref.messageId);
              return (
                !row ||
                ref.expectedRevision !== row.expectedRevision ||
                (staleFirst && ref.messageId === 'fixture-mention')
              );
            })
          )
            return json({ error: 'Requests changed; reread before handling' }, 409);
          for (const ref of refs) ignored.add(ref.messageId);
          undoReceipt = { undoId, remaining: refs.length };
          return json({ undoId, handled: refs.length });
        }
        const match = url.pathname.match(
          /^\/api\/(taste-proposals|profile-updates)\/(taste(?:-approved|-legacy)?|profile)\/(reject|approve)$/,
        );
        if (match && request.method() === 'POST') {
          const id = match[2];
          posts.push({ path: url.pathname, body: request.postData() ? request.postDataJSON() : null });
          if (id === 'taste' && ++tasteAttempts === 1) return json({ error: 'Synthetic source failure' }, 500);
          if (id === 'taste-legacy' && ++legacyAttempts === 1) return json({ error: 'Synthetic legacy failure' }, 500);
          if (id === 'taste-approved') await approveGate;
          states.set(id, match[3] === 'reject' ? 'rejected' : 'approved');
          return json({ proposalId: id, status: states.get(id) });
        }
        const response = fixture.respond(request, url) ?? { status: 404, body: '{}' };
        return route.fulfill({ ...response, headers: { ...response.headers, ...headers } });
      };
      await context.route('**/*', routeRequests);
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
      assert.equal(await inbox.getByRole('checkbox').count(), 4);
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
      const confirm = page.locator('form[data-form="cafeModal"]');
      assert.match(await confirm.innerText(), /Taste proposal/);
      assert.match(await confirm.innerText(), /displayed-digest/);
      assert.match(await confirm.innerText(), /rev 9/);
      await page.screenshot({ path: path.join(evidence, 'confirm.png'), fullPage: true });
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await inbox.getByText(/已处理 3 项 · 失败 1 项|3 processed · 1 failed/).waitFor({ timeout: 20000 });
      assert.deepEqual(
        posts.map((p) => p.path),
        [
          '/api/taste-proposals/taste/reject',
          '/api/profile-updates/profile/reject',
          '/api/concierge/work/mentions/handle',
        ],
      );
      assert.match(await inbox.innerText(), /Synthetic source failure/);
      assert.deepEqual(posts[2].body.requests, [
        { threadId: CURRENT_THREAD, messageId: 'fixture-mention', expectedRevision: 7 },
        { threadId: 'composer-proof-1', messageId: 'fixture-mention-two', expectedRevision: 9 },
      ]);
      await page.screenshot({ path: path.join(evidence, 'partial-result.png'), fullPage: true });
      const popup = () => page.locator('[data-pop="chat.modal"]');
      await popup().locator('[data-act="close"][data-popup="chat.modal"]').last().click();
      hideFailed = true;
      await inbox.locator('[data-act="set"][data-path="cs.ib.time"][data-v="today"]').click();
      await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-retry="true"]').click();
      assert.match(await page.locator('form[data-form="cafeModal"]').innerText(), /Taste proposal/);
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await inbox.getByText(/已处理 1 项 · 失败 0 项|1 processed · 0 failed/).waitFor({ timeout: 20000 });
      await popup()
        .getByText(/已处理 1 项 · 失败 0 项|1 processed · 0 failed/)
        .waitFor();
      await popup().locator('[data-act="close"][data-popup="chat.modal"]').last().click();
      await page.waitForFunction(
        () => document.querySelector('.cafe-inbox [data-act="cafeIbBulkPick"]')?.disabled === false,
      );
      assert.equal(posts.length, 4);
      assert.equal(posts[3].path, '/api/taste-proposals/taste/reject');
      await inbox.locator('[data-act="cafeIbUndo"]').click();
      await inbox.getByText('Second fixture mention').waitFor();
      assert.equal(posts[4].path, '/api/concierge/work/mentions/undo');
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
      assert.equal(posts.length, 6);
      assert.deepEqual(posts[5], {
        path: '/api/taste-proposals/taste-approved/approve',
        body: { decisionDigest: 'displayed-digest' },
      });
      await popup().locator('[data-act="close"][data-popup="chat.modal"]').last().click();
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
      await inbox.locator('[data-act="cafeIbBulkToggle"]').click();
      await inbox.locator('[data-act="cafeIbBulkPick"][data-kind="mention"]').click();
      await inbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="reject"]').click();
      staleFirst = true;
      await confirm.locator('button[type="submit"]').click();
      await popup()
        .getByText(/已处理 1 项 · 失败 1 项|1 processed · 1 failed/)
        .waitFor();
      assert.deepEqual(
        posts.slice(6).map((p) => p.body.requests.map((r) => r.messageId)),
        [['fixture-mention', 'fixture-mention-two'], ['fixture-mention'], ['fixture-mention-two']],
      );
      assert.deepEqual([...ignored], ['fixture-mention-two']);
      await popup().locator('[data-act="modal"][data-retry="true"]').click();
      assert.match(await confirm.innerText(), /fixture-mention · rev 9/);
      assert.doesNotMatch(await confirm.innerText(), /fixture-mention-two/);
      await page.screenshot({ path: path.join(evidence, 'mention-retry.png'), fullPage: true });
      await context.close();
      activeTheme = 'pkg:legacy-inbox';
      states.set('taste-legacy', 'pending');
      items.push({
        ...items[0],
        proposalId: 'taste-legacy',
        summary: 'Legacy theme proposal',
        navigation: {
          ...items[0].navigation,
          approvalCardRef: { threadId: CURRENT_THREAD, messageId: 'taste-legacy-mid' },
        },
      });
      const legacyContext = await browser.newContext({
        viewport: { width: 390, height: 1000 },
        serviceWorkers: 'block',
      });
      await legacyContext.route('**/*', routeRequests);
      page = await legacyContext.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#stream').waitFor();
      await page.locator('[data-entry="inbox"]').first().click();
      const legacyInbox = page.locator('.cafe-inbox');
      await legacyInbox.locator('[data-act="menu"]').first().click();
      await page.getByText(/^(审批记录|Approval records)$/).click();
      await legacyInbox.getByRole('checkbox').waitFor();
      await legacyInbox.getByRole('checkbox').click();
      assert.equal(await legacyInbox.locator('[aria-checked="true"]').count(), 1);
      const beforeLegacy = posts.length;
      await legacyInbox.locator('[data-act="cafeIbBatch"][data-res="reject"]').click();
      await page.locator('form[data-form="cafeModal"]').waitFor();
      assert.equal(posts.length, beforeLegacy);
      assert.match(await page.locator('form[data-form="cafeModal"]').innerText(), /Legacy theme proposal/);
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await popup().getByText('Synthetic legacy failure').waitFor();
      await page.screenshot({ path: path.join(evidence, 'legacy-result.png'), fullPage: true });
      await popup().locator('[data-act="modal"][data-retry="true"]').click();
      await page.locator('form[data-form="cafeModal"] button[type="submit"]').click();
      await popup()
        .getByText(/已处理 1 项 · 失败 0 项|1 processed · 0 failed/)
        .waitFor();
      assert.equal(posts.length, beforeLegacy + 2);
      assert.equal(posts.at(-1).path, '/api/taste-proposals/taste-legacy/reject');
      await legacyContext.close();
      activeTheme = dsh ? 'pkg:dsh-system' : 'sys:1';
      for (let i = 0; i < 18; ++i) {
        const proposalId = 'long-' + i;
        states.set(proposalId, 'pending');
        items.push({
          ...items[0],
          proposalId,
          summary: 'Long proposal ' + i,
          detail: {
            decisionDigest: 'digest-' + i + '-' + 'a'.repeat(64),
            quotes: ['长正文'.repeat(2000) + 'hidden-tail'],
          },
          navigation: {
            ...items[0].navigation,
            approvalCardRef: { threadId: CURRENT_THREAD, messageId: proposalId + '-mid' },
          },
        });
      }
      const longContext = await browser.newContext({ serviceWorkers: 'block' });
      await longContext.route('**/*', routeRequests);
      page = await longContext.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${origin}/thread/${CURRENT_THREAD}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#stream').waitFor();
      if (dsh) await page.waitForFunction(() => typeof PACK_LOADED !== 'undefined' && PACK_LOADED === 'dsh-system');
      await page.locator('[data-entry="inbox"]').first().click();
      const longInbox = page.locator('.cafe-inbox');
      await longInbox.locator('[data-act="cafeIbBulkToggle"]').click();
      await longInbox.locator('[data-act="cafeIbBulkPick"][data-kind="taste"]').click();
      await longInbox.locator('[data-act="modal"][data-v="ibBulk"][data-res="reject"]').click();
      const longForm = popup().locator('form[data-form="cafeModal"]');
      await longForm.getByText(/digest-17/).waitFor();
      const summary = await longForm.innerText();
      assert.doesNotMatch(summary, /hidden-tail/);
      assert.match(summary, /approval:long-17/);
      assert.match(summary, /long-17-mid/);
      const fragments = summary.match(/(?:长正文)+/g) ?? [];
      assert.equal(fragments.length, 18);
      assert.ok(fragments.every((text) => text.length <= 200));
      assert.ok(summary.includes('digest-17-' + 'a'.repeat(64)));
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const last = longForm.getByText(/digest-17/);
        await last.scrollIntoViewIfNeeded();
        const bounds = await longForm.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right, scroll: el.scrollWidth, client: el.clientWidth };
        });
        assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.scroll <= bounds.client);
        assert.ok(
          await last.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
          `Last confirmation entry is clipped at ${width}px`,
        );
        assert.ok(await last.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight));
        await longForm.locator('button[type="submit"]').click({ trial: true });
        await page.screenshot({ path: path.join(evidence, `long-list-${width}.png`), fullPage: true });
      }
      assert.equal(posts.length, beforeLegacy + 2);
      await longContext.close();
      assert.deepEqual(errors, []);
      assert.ok(requests.filter((r) => r.path === '/api/approval-hub/pending').length >= 6);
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
            groupedMentions: 2,
            undoRestored: 2,
            conflictIsolated: true,
            longList: { theme: activeTheme, version: dsh?.version ?? theme.version, count: 18, widths: [390, 1440] },
            offPageRetry: true,
            legacyConfirmationAndResult: true,
            freshHubReads: requests.filter((r) => r.path === '/api/approval-hub/pending').length,
            source: 'real Next default and controlled imported legacy-layout fixture; no production API',
          },
          null,
          2,
        ) + '\n',
      );
      console.log(JSON.stringify({ status: 'passed', evidence, posts: posts.length, layouts }));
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
