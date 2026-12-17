const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const {
  createAuthPopupGrantStore,
  createRendererLinkOrigins,
  createVersionedRendererUrl,
  isAllowedAuthPopupNavigation,
  isAllowedRendererLink,
  isAllowedRendererDownload,
  resolveRendererLinkOrigins,
} = require('./renderer-link-policy');

describe('renderer popup link policy', () => {
  const appOrigin = 'http://localhost:3003';
  const apiOrigin = 'http://localhost:3004';
  const previewOrigin = 'http://localhost:4100';
  const approvedLocalOrigins = new Set([appOrigin, apiOrigin, previewOrigin]);

  test('allows HTTPS links for the system browser', () => {
    assert.equal(isAllowedRendererLink('https://example.com/releases'), true);
  });

  test('auth popups require a matching one-time capability grant', () => {
    let clock = 1_000;
    const store = createAuthPopupGrantStore({ now: () => clock, ttlMs: 1_000 });
    const { id } = store.register({
      windowName: 'collective-human-auth',
      openerOrigin: 'http://localhost:5201',
      callbackOrigin: 'http://localhost:5201',
      destinations: ['https://github.com'],
    });
    const details = {
      url: 'about:blank',
      frameName: 'collective-human-auth',
      referrer: { url: 'http://localhost:5201/collective' },
    };
    const grant = store.takeForOpen(details);
    assert.equal(grant?.id, id);
    assert.equal(grant?.openerOrigin, 'http://localhost:5201');
    assert.equal(grant?.callbackOrigin, 'http://localhost:5201');
    assert.deepEqual([...grant.destinations], ['https://github.com']);
    assert.equal(store.takeForOpen(details), undefined, 'a grant is consumed by the first matching popup');

    const second = store.register({
      windowName: 'collective-provider-setup',
      openerOrigin: 'http://localhost:5201',
      callbackOrigin: 'http://localhost:5201',
      destinations: ['https://github.com'],
    });
    assert.equal(
      store.takeForOpen({
        url: 'about:blank',
        frameName: 'collective-provider-setup',
        referrer: { url: 'http://localhost:5202/' },
      }),
      undefined,
      'an unregistered opener port must not consume a grant',
    );
    assert.equal(
      store.takeForOpen({
        url: 'https://evil.example/',
        frameName: 'collective-provider-setup',
        referrer: { url: 'http://localhost:5201/' },
      }),
      undefined,
      'only about:blank popups may use a grant',
    );
    assert.equal(store.revoke(second.id), true);
    assert.equal(
      store.takeForOpen({
        url: 'about:blank',
        frameName: 'collective-provider-setup',
        referrer: { url: 'http://localhost:5201/' },
      }),
      undefined,
    );

    const expiring = store.register({
      windowName: 'collective-human-auth',
      openerOrigin: 'http://localhost:5201',
      callbackOrigin: 'http://localhost:5201',
      destinations: ['https://github.com'],
    });
    clock += 1_001;
    assert.equal(
      store.takeForOpen({ ...details, frameName: 'collective-human-auth' }),
      undefined,
      'expired grants must not open popups',
    );
    assert.equal(store.revoke(expiring.id), false);
  });

  test('auth popup navigation is bound to the registered callback and destinations', () => {
    const grant = {
      callbackOrigin: 'http://localhost:5201',
      destinations: new Set(['https://github.com']),
    };
    assert.equal(isAllowedAuthPopupNavigation('about:blank', grant), true);
    assert.equal(isAllowedAuthPopupNavigation('https://github.com/login/oauth/authorize', grant), true);
    assert.equal(isAllowedAuthPopupNavigation('https://github.com/settings/apps/new', grant), true);
    assert.equal(isAllowedAuthPopupNavigation('http://localhost:5201/?providerConfigured=1', grant), true);
    assert.equal(
      isAllowedAuthPopupNavigation('http://localhost:5202/?providerConfigured=1', grant),
      false,
      'a sibling loopback port must be rejected',
    );
    assert.equal(isAllowedAuthPopupNavigation('http://localhost:5201.evil.example/', grant), false);
    assert.equal(isAllowedAuthPopupNavigation('https://evil.example/', grant), false);
    assert.equal(isAllowedAuthPopupNavigation('https://github.com.evil.example/', grant), false);
    assert.equal(isAllowedAuthPopupNavigation('https://gist.github.com/', grant), false);
    assert.equal(isAllowedAuthPopupNavigation('file:///private.txt', grant), false);
  });

  test('allows links on the exact app, API, and preview loopback origins', () => {
    assert.equal(
      isAllowedRendererLink(`${appOrigin}/uploads/screenshot.png`, approvedLocalOrigins),
      true,
      'same-origin links are served through the web rewrite',
    );
    assert.equal(
      isAllowedRendererLink(`${apiOrigin}/uploads/artifact.pdf`, approvedLocalOrigins),
      true,
      'explicit API-origin artifacts remain usable',
    );
    assert.equal(
      isAllowedRendererLink(`${previewOrigin}/?__preview_port=5173`, approvedLocalOrigins),
      true,
      'preview gateway popups remain usable without admitting the target dev-server port',
    );
  });

  test('derives the admitted preview origin from an exact gateway port', () => {
    const runtimeOrigins = createRendererLinkOrigins({
      appOrigin,
      apiOrigin,
      previewGatewayPort: 4317,
    });

    assert.equal(
      isAllowedRendererLink('http://localhost:4317/?__preview_port=5173', runtimeOrigins),
      true,
      'the configured preview gateway must remain usable',
    );
    assert.equal(
      isAllowedRendererLink('http://localhost:4100/?__preview_port=5173', runtimeOrigins),
      false,
      'the default gateway must not remain admitted after configuration moves it',
    );
  });

  test('derives the admitted preview origin from runtime status when port zero is configured', async () => {
    const runtimeOrigins = await resolveRendererLinkOrigins({
      appOrigin,
      apiOrigin,
      loadPreviewGatewayStatus: async () => ({ available: true, gatewayPort: 4317 }),
    });

    assert.equal(
      isAllowedRendererLink('http://localhost:4317/?__preview_port=5173', runtimeOrigins),
      true,
      'the ephemeral preview gateway origin must remain usable',
    );
    assert.equal(
      isAllowedRendererLink('http://localhost:4100/?__preview_port=5173', runtimeOrigins),
      false,
      'runtime discovery must not admit the default or arbitrary sibling ports',
    );
  });

  test('admits no preview origin when runtime status reports the gateway unavailable', async () => {
    const runtimeOrigins = await resolveRendererLinkOrigins({
      appOrigin,
      apiOrigin,
      loadPreviewGatewayStatus: async () => ({ available: false, gatewayPort: 4100 }),
    });

    assert.deepEqual(runtimeOrigins, new Set([appOrigin, apiOrigin]));
  });

  test('fails closed when the configured preview gateway port is invalid', () => {
    const configuredOrigins = createRendererLinkOrigins({
      appOrigin,
      apiOrigin,
      previewGatewayPort: Number.NaN,
    });

    assert.deepEqual(configuredOrigins, new Set([appOrigin, apiOrigin]));
  });

  test('rejects HTTP origin lookalikes and sibling loopback ports', () => {
    for (const url of [
      'http://localhost:3003@attacker.example/uploads/screenshot.png',
      'http://localhost:3003.attacker.example/uploads/screenshot.png',
      'http://localhost:3005/uploads/screenshot.png',
      'http://127.0.0.1:3003/uploads/screenshot.png',
      'http://example.com/uploads/screenshot.png',
    ]) {
      assert.equal(isAllowedRendererLink(url, approvedLocalOrigins), false, url);
    }
  });

  test('rejects non-HTTPS and malformed links', () => {
    assert.equal(isAllowedRendererLink('http://localhost:3003/uploads/screenshot.png'), false);
    assert.equal(isAllowedRendererLink('file:///home/user/private.txt'), false);
    assert.equal(isAllowedRendererLink('not a URL'), false);
  });
});

describe('renderer download navigation policy', () => {
  const appOrigin = 'http://localhost:3003';
  const apiOrigin = 'http://localhost:3004';

  test('allows only API-origin upload resources to enter Electron download handling', () => {
    assert.equal(isAllowedRendererDownload(`${apiOrigin}/uploads/report.pdf`, apiOrigin), true);
    assert.equal(isAllowedRendererDownload(`${apiOrigin}/uploads/report.pdf?download=1#page=2`, apiOrigin), true);
  });

  test('keeps arbitrary API navigation and origin lookalikes blocked', () => {
    for (const url of [
      `${apiOrigin}/api/session`,
      `${apiOrigin}/uploads`,
      `${apiOrigin}/uploads-evil/report.pdf`,
      `${appOrigin}/uploads/report.pdf`,
      'http://localhost:3005/uploads/report.pdf',
      'http://localhost:3004@attacker.example/uploads/report.pdf',
      'http://user@localhost:3004/uploads/report.pdf',
      'not a URL',
    ]) {
      assert.equal(isAllowedRendererDownload(url, apiOrigin), false, url);
    }
  });
});

describe('desktop renderer entry URL', () => {
  test('keys the entry document by packaged version without changing its trusted origin', () => {
    const appOrigin = 'http://localhost:3003';
    const current = createVersionedRendererUrl(appOrigin, '0.12.0-rc.1105.13');
    const previous = createVersionedRendererUrl(appOrigin, '0.12.0-rc.1105.12');

    assert.equal(new URL(current).origin, appOrigin);
    assert.equal(new URL(current).searchParams.get('__clowder_desktop_version'), '0.12.0-rc.1105.13');
    assert.notEqual(current, previous, 'a prior service-worker document cache must not own the next package entry URL');
  });
});
