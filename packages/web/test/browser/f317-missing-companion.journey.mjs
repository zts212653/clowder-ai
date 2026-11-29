import assert from 'node:assert/strict';

/** Browser transport/cookies and shipped owner routes; only unrelated chat data stays synthetic. */
export async function verifyMissingCompanionSelection(harness, screenshot) {
  await import('tsx/esm');
  const { createWebPreferencesFixture } = await import('../../../api/test/helpers/f317-web-preferences-fixture.ts');
  const rosterReady = Promise.withResolvers();
  let settings, f;
  try {
    f = await harness.open('missing', 1280, 'v2', async ({ page, fixture }) => {
      settings = await createWebPreferencesFixture(fixture.config);
      await page.route('**/api/**', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (!['/api/session', '/api/concierge/config', '/api/cats'].includes(url.pathname)) return route.fallback();
        fixture.calls.push({
          path: url.pathname,
          query: url.search,
          method: request.method(),
          body: request.postData() ?? '',
        });
        const response = await settings.app.inject({
          method: request.method(),
          url: `${url.pathname}${url.search}`,
          headers: await request.allHeaders(),
          ...(request.postData() ? { payload: request.postData() } : {}),
        });
        await route.fulfill({
          status: response.statusCode,
          headers: Object.fromEntries(
            Object.entries(response.headers).map(([key, value]) => [
              key,
              Array.isArray(value) ? value.join('\n') : String(value),
            ]),
          ),
          body: response.body,
        });
      });
    });
    assert.ok(
      (await f.context.cookies()).some((cookie) => cookie.httpOnly),
      'the real session endpoint issued a browser cookie',
    );
    await f.companion();
    await f.page.getByRole('link', { name: '伴随设置', exact: true }).click();
    await f.page.waitForURL('**/settings?s=concierge');
    await f.page.locator('input[value="合成保存人设"]').waitFor();
    const select = f.page
      .locator('section')
      .filter({ has: f.page.getByRole('heading', { name: '陪伴者', exact: true }) })
      .getByRole('combobox');
    const writes = () => f.fixture.calls.filter((x) => x.path === '/api/concierge/config' && x.method === 'PUT');
    const savedMember = async () => (await settings.config.getSaved(settings.ownerId)).dutyCatProfileId;
    assert.equal(await select.inputValue(), 'sonnet');
    assert.equal(await select.locator('option:checked').innerText(), 'sonnet — 不可用');
    assert.equal(await select.locator('option:checked').isDisabled(), true);
    assert.equal(writes().length, 0);
    assert.equal(await savedMember(), 'sonnet');
    const ordinary = await f.page.evaluate(async () =>
      (await fetch('/api/concierge/config', { credentials: 'include' })).json(),
    );
    assert.equal(ordinary.config.dutyCatProfileId, 'only-member', 'ordinary reads retain routing substitution');

    const unrelatedSave = f.page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/concierge/config' &&
        response.request().method() === 'PUT' &&
        response.ok(),
    );
    await f.page.locator('input[name="skin"][value="xianxian-living"]').check();
    await unrelatedSave;
    assert.equal(
      await select.inputValue(),
      'sonnet',
      'an unrelated PUT must not replace the displayed saved selection',
    );
    assert.equal(await savedMember(), 'sonnet');
    assert.deepEqual(JSON.parse(writes()[0].body), { skin: 'xianxian-living' });

    let failRoster = true;
    const rosterRoute = async (route) => {
      if (failRoster)
        return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"roster unavailable"}' });
      await rosterReady.promise;
      await route.fallback();
    };
    await f.page.route('**/api/cats', rosterRoute);
    const failedRead = f.page.waitForResponse(
      (response) => response.url().endsWith('/api/cats') && response.status() === 503,
    );
    await f.page.reload({ waitUntil: 'domcontentloaded' });
    await failedRead;
    await f.page.locator('input[value="合成保存人设"]').waitFor();
    assert.equal(await select.inputValue(), 'sonnet');
    assert.equal(await select.locator('option:checked').innerText(), 'sonnet — 成员信息尚未读到');
    failRoster = false;
    await f.page.evaluate(() => window.dispatchEvent(new Event('cat-config-changed')));
    assert.equal(await select.inputValue(), 'sonnet');
    assert.equal(await select.locator('option:checked').innerText(), 'sonnet — 成员信息尚未读到');
    assert.equal(writes().length, 1);
    rosterReady.resolve();
    await select.locator('option[value="only-member"]').waitFor({ state: 'attached' });
    assert.equal(await select.locator('option:checked').innerText(), 'sonnet — 不可用');
    await f.page.unroute('**/api/cats', rosterRoute);
    assert.equal(await select.inputValue(), 'sonnet');
    assert.equal(await select.locator('option:not([disabled])').count(), 1);
    await select.scrollIntoViewIfNeeded();
    await screenshot(f.page, 'missing-companion-before');

    const selected = f.page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/concierge/config' &&
        response.request().method() === 'PUT' &&
        response.ok(),
    );
    await select.selectOption('only-member');
    await selected;
    assert.equal(writes().length, 2);
    assert.deepEqual(JSON.parse(writes()[1].body), { dutyCatProfileId: 'only-member' });
    assert.equal(await savedMember(), 'only-member');
    await f.page.reload();
    await f.page.locator('input[value="合成保存人设"]').waitFor();
    assert.equal(await select.inputValue(), 'only-member');
    assert.equal(await select.locator('option[disabled]').count(), 0);
    assert.equal(writes().length, 2);
    const stored = await settings.config.getSaved(settings.ownerId);
    assert.equal(stored.skin, 'xianxian-living');
    assert.deepEqual(stored.ballPosition, { x: 83, y: 127 });
    assert.equal(stored.muted, true);
    const native = await f.page.evaluate(async () => {
      const response = await fetch('/api/concierge/config?view=settings', { credentials: 'include' });
      return { status: response.status, body: await response.json() };
    });
    assert.equal(native.status, 200, JSON.stringify(native));
    assert.equal(native.body.config.dutyCatProfileId, 'only-member');
    assert.equal(native.body.selectedCompanionStatus, 'available');
    assert.deepEqual(f.errors, []);
    await select.scrollIntoViewIfNeeded();
    await screenshot(f.page, 'missing-companion-saved');
    console.log(
      JSON.stringify({
        scenario: 'F317 U9',
        url: f.page.url(),
        saved: stored.dutyCatProfileId,
        writes: writes().length,
        nativeAvailable: true,
      }),
    );
  } catch (error) {
    if (f) {
      await screenshot(f.page, 'missing-companion-failed');
      throw new Error(
        JSON.stringify({
          cause: String(error),
          url: f.page.url(),
          body: await f.page.locator('body').innerText(),
          errors: f.errors,
          requests: f.fixture.calls.filter((x) => /concierge\/config|cats|session/.test(x.path)),
        }),
        { cause: error },
      );
    }
    throw error;
  } finally {
    rosterReady.resolve();
    await f?.close();
    await settings?.close();
  }
}
