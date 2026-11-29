const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { describe, it } = require('node:test');
const { pathToFileURL } = require('node:url');
const { API_TRAFFIC_SAMPLES, matchRoute, routesFromRuntimeCaching } = require('./helpers/service-worker-routes.cjs');

const configPath = path.resolve(__dirname, '../next.config.js');
const packageJsonPath = path.resolve(__dirname, '../package.json');
const browserTestPath = path.resolve(__dirname, 'browser');
const nextDevTestEnvironmentPath = path.join(browserTestPath, 'next-dev-test-environment.mjs');
const ENV_KEYS = [
  'NEXT_PUBLIC_API_URL',
  'API_SERVER_PORT',
  'FRONTEND_PORT',
  'CAT_CAFE_WEB_BUILD_REVISION',
  'CAT_CAFE_DEPLOYMENT_REVISION_REQUIRED',
  'CAT_CAFE_DEPLOYMENT_ID',
  'CAT_CAFE_F307_WORKBENCH_GATE_ACTIVATION',
  'ENABLE_PWA_IN_DEV',
  'CAT_CAFE_WEB_TEST_DIST_DIR',
  'CAT_CAFE_WEB_TEST_TSCONFIG',
  'CAT_CAFE_DESKTOP_WEB_BUILD',
  'NODE_ENV',
];

function withEnv(overrides, run) {
  const snapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, overrides);
    delete require.cache[configPath];
    return run(require(configPath));
  } finally {
    delete require.cache[configPath];
    for (const key of ENV_KEYS) {
      const value = snapshot[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function loadConfigWithPwaCapture() {
  let capturedPwaOptions;
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@ducanh2912/next-pwa') {
      return {
        ...originalLoad.call(this, request, parent, isMain),
        default: (pwaOptions) => {
          capturedPwaOptions = pwaOptions;
          return (config) => config;
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[configPath];
    require(configPath);
    return capturedPwaOptions;
  } finally {
    delete require.cache[configPath];
    Module._load = originalLoad;
  }
}

it('precache includes current CSS without eagerly caching every retained historical version', async () => {
  const currentUrl = require('../src/generated/vendor-stylesheets.json')[0];
  const historicalUrl = currentUrl.replace(/\.[a-f0-9]{16}\.css$/, '.0000000000000000.css');
  const entries = [
    { url: currentUrl.slice(1), revision: 'current' },
    { url: historicalUrl, revision: 'historical' },
    { url: 'vendor/app/theme-tokens.css', revision: 'legacy-alias' },
    { url: '_next/static/css/document.css', revision: 'next-owned' },
  ];
  const options = loadConfigWithPwaCapture();
  const result = await options.workboxOptions.manifestTransforms[0](entries);
  assert.deepEqual(result.manifest, [entries[0], entries[2], entries[3]]);
  assert.deepEqual(result.warnings, []);
});

describe('service worker runtime routes', () => {
  const routes = () => routesFromRuntimeCaching(loadConfigWithPwaCapture().workboxOptions.runtimeCaching);

  it('leaves API and Socket.IO requests to the browser so aborts and redelivery stay native', () => {
    // Library defaults would bring back the `apis` and `cross-origin` caching routes.
    assert.equal(loadConfigWithPwaCapture().extendDefaultRuntimeCaching, false);
    for (const href of API_TRAFFIC_SAMPLES) {
      assert.equal(matchRoute(routes(), href), null, `${href} must not be handled by the service worker`);
    }
  });

  it('keeps the offline shell and static asset caches', () => {
    const expected = [
      ['http://localhost:3003/_next/static/chunks/main-abc123.js', {}, 'next-static-js-assets'],
      ['http://localhost:3003/icons/icon-192x192.png', {}, 'static-assets'],
      ['http://localhost:3003/uploads/cat.png', {}, 'static-assets'],
      ['http://localhost:3003/thread/thread_a', {}, 'pages'],
      ['http://localhost:3003/thread/thread_a', { RSC: '1' }, 'pages-rsc'],
      ['https://fonts.gstatic.com/s/inter/v1/a.woff2', {}, 'google-fonts-webfonts'],
    ];
    for (const [href, headers, cacheName] of expected) {
      assert.equal(matchRoute(routes(), href, { headers }), cacheName, href);
    }
  });
});

describe('next.config frame policy', () => {
  for (const mode of ['development', 'production']) {
    it(`only allows the workspace document in a same-origin frame in ${mode}`, async () => {
      await withEnv({ NODE_ENV: mode }, async (config) => {
        const rules = await config.headers();
        assert.deepEqual(
          rules.map((rule) => rule.source),
          ['/:path*', '/workspace-document'],
        );
        const [consoleHeaders, documentHeaders] = rules.map(({ headers }) =>
          Object.fromEntries(headers.map(({ key, value }) => [key, value])),
        );
        assert.equal(consoleHeaders['X-Frame-Options'], 'DENY');
        assert.match(consoleHeaders['Content-Security-Policy'], /^frame-ancestors 'none';/u);
        assert.equal(documentHeaders['X-Frame-Options'], 'SAMEORIGIN');
        assert.equal(
          documentHeaders['Content-Security-Policy'],
          consoleHeaders['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
        );
        assert.equal(documentHeaders['Content-Security-Policy'].includes("'unsafe-eval'"), mode === 'development');
      });
    });
  }
});

describe('next.config rewrites', () => {
  it('compiles desktop images without writing an optimizer cache into the installed application', () => {
    const { getImgProps } = require('next/dist/shared/lib/get-img-props');
    const { imageConfigDefault } = require('next/dist/shared/lib/image-config');
    const defaultLoader = require('next/dist/shared/lib/image-loader').default;
    const image = (config) =>
      getImgProps(
        { src: '/cats/fixture.png', width: 64, height: 64, alt: 'fixture' },
        { imgConf: { ...imageConfigDefault, ...config.images }, defaultLoader },
      ).props;
    withEnv({ NODE_ENV: 'production', CAT_CAFE_DESKTOP_WEB_BUILD: '1' }, (config) => {
      assert.equal(config.images?.unoptimized, true);
      assert.equal(image(config).src, '/cats/fixture.png');
      assert.equal(image(config).srcSet, undefined);
    });
    withEnv({ NODE_ENV: 'production' }, (config) => {
      assert.notEqual(config.images?.unoptimized, true, 'ordinary Web deployments retain image optimization');
      assert.match(image(config).src, /^\/_next\/image\?/);
    });
  });

  it('uses non-adjacent configured API defaults when FRONTEND_PORT selects that Web port', async () => {
    const originalLoad = Module._load;
    Module._load = function loadSyntheticDefaults(request, parent, isMain) {
      const actual = originalLoad.call(this, request, parent, isMain);
      if (request !== '../shared/src/deployment-defaults.ts') return actual;
      return { ...actual, deploymentDefaults: { ...actual.deploymentDefaults, webPort: 4510, apiPort: 4599 } };
    };
    try {
      await withEnv({ FRONTEND_PORT: '4510' }, async (config) => {
        const rewrites = await config.rewrites();
        assert.equal(rewrites[0].destination, 'http://localhost:4599/api/:path*');
      });
    } finally {
      Module._load = originalLoad;
    }
  });

  it('proxies /api, /socket.io, and /uploads to default API port', async () => {
    await withEnv({}, async (config) => {
      const rewrites = await config.rewrites();
      assert.deepEqual(rewrites, [
        { source: '/api/:path*', destination: 'http://localhost:3004/api/:path*' },
        { source: '/socket.io/:path*', destination: 'http://localhost:3004/socket.io/:path*' },
        { source: '/uploads/:path*', destination: 'http://localhost:3004/uploads/:path*' },
      ]);
    });
  });

  it('respects NEXT_PUBLIC_API_URL', async () => {
    await withEnv({ NEXT_PUBLIC_API_URL: 'http://myhost:9000' }, async (config) => {
      const rewrites = await config.rewrites();
      assert.equal(rewrites[0].destination, 'http://myhost:9000/api/:path*');
      assert.equal(rewrites[1].destination, 'http://myhost:9000/socket.io/:path*');
      assert.equal(rewrites[2].destination, 'http://myhost:9000/uploads/:path*');
    });
  });

  it('respects API_SERVER_PORT', async () => {
    await withEnv({ API_SERVER_PORT: '4000' }, async (config) => {
      const rewrites = await config.rewrites();
      assert.equal(rewrites[0].destination, 'http://localhost:4000/api/:path*');
    });
  });

  it('respects FRONTEND_PORT (API = frontend + 1)', async () => {
    await withEnv({ FRONTEND_PORT: '5000' }, async (config) => {
      const rewrites = await config.rewrites();
      assert.equal(rewrites[0].destination, 'http://localhost:5001/api/:path*');
    });
  });

  it('embeds the exact Web bundle revision into client code', () => {
    const revision = 'a'.repeat(40);
    withEnv({ CAT_CAFE_WEB_BUILD_REVISION: revision }, (config) => {
      assert.equal(config.env?.NEXT_PUBLIC_CAT_CAFE_BUILD_REVISION, revision);
    });
  });

  it('can require document/server revision verification in the browser regression harness', () => {
    withEnv({ CAT_CAFE_DEPLOYMENT_REVISION_REQUIRED: '1' }, (config) => {
      assert.equal(config.env?.NEXT_PUBLIC_CAT_CAFE_DEPLOYMENT_REVISION_REQUIRED, '1');
    });
  });

  it('marks ordinary development and Alpha clients as PWA-disabled', () => {
    withEnv({ NODE_ENV: 'development', CAT_CAFE_DEPLOYMENT_ID: 'alpha' }, (config) => {
      assert.equal(config.env?.NEXT_PUBLIC_CAT_CAFE_PWA_ENABLED, '0');
    });
  });

  it('keeps the production PWA client enabled', () => {
    withEnv({ NODE_ENV: 'production', CAT_CAFE_DEPLOYMENT_ID: 'runtime' }, (config) => {
      assert.equal(config.env?.NEXT_PUBLIC_CAT_CAFE_PWA_ENABLED, '1');
    });
  });

  it('keeps explicitly enabled development PWA semantics intact', () => {
    withEnv({ NODE_ENV: 'development', ENABLE_PWA_IN_DEV: '1' }, (config) => {
      assert.equal(config.env?.NEXT_PUBLIC_CAT_CAFE_PWA_ENABLED, '1');
    });
  });

  it('does not expose an F307 build-time activation switch', () => {
    for (const env of [
      { NODE_ENV: 'production', CAT_CAFE_F307_WORKBENCH_GATE_ACTIVATION: '1' },
      { NODE_ENV: 'development', CAT_CAFE_DEPLOYMENT_ID: 'runtime' },
      { NODE_ENV: 'development', CAT_CAFE_DEPLOYMENT_ID: 'alpha' },
    ]) {
      withEnv(env, (config) => {
        assert.equal(Object.hasOwn(config.env ?? {}, 'NEXT_PUBLIC_F307_WORKBENCH_GATE_ALLOWED'), false);
      });
    }
  });

  it('isolates a browser test dev server from production build artifacts', () => {
    withEnv(
      {
        CAT_CAFE_WEB_TEST_DIST_DIR: '.next-test-f294-example',
        CAT_CAFE_WEB_TEST_TSCONFIG: 'tsconfig.next-test-f294-example.json',
      },
      (config) => {
        assert.equal(config.distDir, '.next-test-f294-example');
        assert.equal(config.typescript?.tsconfigPath, 'tsconfig.next-test-f294-example.json');
      },
    );
  });

  it('rejects an unpaired or unsafe browser test build path', () => {
    assert.throws(
      () => withEnv({ CAT_CAFE_WEB_TEST_DIST_DIR: '../shared-next' }, () => {}),
      /must name an isolated \.next-test-\* directory/,
    );
    assert.throws(
      () => withEnv({ CAT_CAFE_WEB_TEST_DIST_DIR: '.next-test-f294-example' }, () => {}),
      /must be provided together/,
    );
  });

  it('keeps every browser-test Next dev server out of the production .next directory', () => {
    const offenders = fs
      .readdirSync(browserTestPath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
      .filter((entry) => {
        const source = fs.readFileSync(path.join(browserTestPath, entry.name), 'utf8');
        if (!source.includes("[NEXT_BIN, 'dev'")) return false;
        const usesSharedIsolation =
          source.includes("from './next-dev-test-environment.mjs'") && /env:\s*[A-Za-z_$][\w$]*\.env/.test(source);
        const configuresIsolationDirectly =
          source.includes('CAT_CAFE_WEB_TEST_DIST_DIR') && source.includes('CAT_CAFE_WEB_TEST_TSCONFIG');
        return !usesSharedIsolation && !configuresIsolationDirectly;
      })
      .map((entry) => entry.name)
      .sort();

    assert.deepEqual(
      offenders,
      [],
      `Next dev browser tests must isolate build artifacts from production .next: ${offenders.join(', ')}`,
    );
  });

  it('creates and cleans a paired isolated Next dev artifact environment', async () => {
    const { createNextDevTestEnvironment } = await import(pathToFileURL(nextDevTestEnvironmentPath));
    const isolation = await createNextDevTestEnvironment('contract', { NEXT_PUBLIC_API_URL: 'http://fixture' });

    try {
      assert.match(isolation.env.CAT_CAFE_WEB_TEST_DIST_DIR, /^\.next-test-contract-/);
      assert.match(isolation.env.CAT_CAFE_WEB_TEST_TSCONFIG, /^tsconfig\.next-test-contract-.*\.json$/);
      assert.equal(isolation.env.NEXT_PUBLIC_API_URL, 'http://fixture');
      assert.equal(isolation.env.API_SERVER_PORT, undefined);
      assert.equal(isolation.env.FRONTEND_PORT, undefined);
      assert.equal(fs.existsSync(isolation.distDirPath), true);
      assert.equal(fs.existsSync(isolation.tsconfigPath), true);
    } finally {
      await isolation.cleanup();
    }

    assert.equal(fs.existsSync(isolation.distDirPath), false);
    assert.equal(fs.existsSync(isolation.tsconfigPath), false);
  });

  it('binds an explicit test backend after discarding inherited runtime ports', async () => {
    const { createNextDevTestEnvironment } = await import(pathToFileURL(nextDevTestEnvironmentPath));
    const isolation = await createNextDevTestEnvironment('contract-backend', {
      NEXT_PUBLIC_API_URL: 'http://127.0.0.1:59231',
      API_SERVER_PORT: '59231',
    });
    try {
      assert.equal(isolation.env.API_SERVER_PORT, '59231');
      assert.equal(isolation.env.FRONTEND_PORT, undefined);
      await withEnv(isolation.env, async (config) => {
        assert.deepEqual(
          (await config.rewrites()).map((rule) => new URL(rule.destination).origin),
          Array(3).fill('http://localhost:59231'),
        );
      });
    } finally {
      await isolation.cleanup();
    }
  });

  for (const apiUrl of [undefined, '']) {
    it(`isolates actual rewrites when the fixture backend is ${apiUrl === '' ? 'empty' : 'omitted'}`, async () => {
      const { createNextDevTestEnvironment } = await import(pathToFileURL(nextDevTestEnvironmentPath));
      const overrides =
        apiUrl === undefined ? {} : { NEXT_PUBLIC_API_URL: apiUrl, CAT_CAFE_DEPLOYMENT_ID: 'feature-test' };
      const isolation = await createNextDevTestEnvironment('contract-no-backend', overrides);
      let origin;
      try {
        const rules = await withEnv(isolation.env, (config) => config.rewrites());
        assert.ok(
          rules.every((rule) => new URL(rule.destination).port !== '3002'),
          JSON.stringify(rules),
        );
        assert.ok(
          Number(isolation.env.API_SERVER_PORT) > 0,
          'A backend-free fixture must own an explicit isolated target',
        );
        origin = `http://localhost:${isolation.env.API_SERVER_PORT}`;
        assert.notEqual(new URL(origin).port, '3002');
        assert.equal(new URL(isolation.env.NEXT_PUBLIC_API_URL).port, new URL(origin).port);
        await withEnv(isolation.env, async (config) => {
          const rules = await config.rewrites();
          assert.deepEqual(
            rules.map((rule) => new URL(rule.destination).origin),
            Array(3).fill(origin),
          );
          for (const rule of rules) {
            const response = await fetch(rule.destination.replace(':path*', 'missing-fixture'));
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { error: 'test_backend_not_configured' });
          }
        });
      } finally {
        await isolation.cleanup();
      }
      await assert.rejects(fetch(`${origin}/api/missing-fixture`), /fetch failed/);
      assert.equal(fs.existsSync(isolation.distDirPath), false);
      assert.equal(fs.existsSync(isolation.tsconfigPath), false);
    });
  }

  it('keeps next-pwa in dependencies because next.config requires it at build time', () => {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    assert.equal(
      packageJson.dependencies?.['@ducanh2912/next-pwa'],
      '^10.2.9',
      'next.config.js requires @ducanh2912/next-pwa during next build, so it cannot live in devDependencies',
    );
    assert.equal(packageJson.devDependencies?.['@ducanh2912/next-pwa'], undefined);
  });

  it('leaves service worker registration to the app', () => {
    const pwaOptions = loadConfigWithPwaCapture();
    assert.notEqual(pwaOptions?.disable, true, 'the production build must still generate the worker');
    assert.equal(pwaOptions?.register, false, 'Workbox must not also register the worker automatically');
  });

  it('does not hard reload the PWA when network connectivity returns', () => {
    const pwaOptions = loadConfigWithPwaCapture();

    assert.equal(
      pwaOptions?.reloadOnOnline,
      false,
      'Realtime chat must reconnect without next-pwa injecting location.reload() on the online event',
    );
  });

  it('retains the packaged desktop version parameter in service-worker cache keys', () => {
    const pwaOptions = loadConfigWithPwaCapture();
    const ignoredParameters = pwaOptions?.workboxOptions?.ignoreURLParametersMatching;

    assert.ok(Array.isArray(ignoredParameters), 'the PWA URL-parameter cache policy must be explicit');
    assert.equal(
      ignoredParameters.some((pattern) => pattern.test('__clowder_desktop_version')),
      false,
      'a previous package must not collapse a versioned Electron entry URL onto its cached root document',
    );
  });
});
