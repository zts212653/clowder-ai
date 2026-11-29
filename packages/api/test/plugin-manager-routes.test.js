import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';

import { PluginManagerServiceError } from '../dist/domains/plugin/index.js';
import { PluginManagerBindings } from '../dist/domains/plugin/manager/plugin-manager-bindings.js';
import { PluginSharedExtensionError } from '../dist/domains/plugin/shared-extension/plugin-shared-extension.js';
import { MemoryConnectorThreadBindingStore } from '../dist/infrastructure/connectors/ConnectorThreadBindingStore.js';
import { pluginManagerUploadRoutes, registerPluginManagerRoutes } from '../dist/routes/plugin-manager-routes.js';

const ownerUserId = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
const readHeaders = { 'x-test-session-user': ownerUserId };
const writeHeaders = {
  host: 'localhost:3004',
  origin: 'http://localhost:5173',
  'x-test-session-user': ownerUserId,
};

const listed = {
  plugins: [
    {
      pluginId: 'official.video',
      pluginInstanceId: null,
      displayName: 'Video',
      source: {
        kind: 'catalog',
        catalogId: 'video',
        packageName: '@clowder-ai/video',
        trust: 'official',
      },
      availableVersion: '1.0.0',
      installedVersion: null,
      packageDigest: null,
      artifact: 'absent',
      config: 'incomplete',
      auth: 'not-required',
      intent: 'disabled',
      live: 'stopped',
      lifecycleRevision: null,
      capabilitySummary: [],
      actions: { install: true, setEnabled: false, uninstall: false, blockingReasons: [] },
    },
  ],
  catalog: { status: 'degraded', refreshedAt: 1_000, message: 'stale cache' },
};

async function harness({
  overrides = {},
  auditAppend,
  callbackRegistry,
  upload = false,
  asset,
  documentation,
  contributions,
  bindings,
  addressedTargets,
  installedMigration,
} = {}) {
  const calls = [];
  const audits = [];
  const manager = {
    listLocal: async () => {
      calls.push(['list-local']);
      return { ...listed, catalog: { status: 'loading', refreshedAt: null } };
    },
    getLocal: async (pluginId) => {
      calls.push(['get-local', pluginId]);
      return {
        plugin: { ...listed.plugins[0], capabilities: [], configFields: [] },
        catalog: { status: 'loading', refreshedAt: null },
      };
    },
    list: async () => {
      calls.push(['list']);
      return listed;
    },
    search: async (query) => {
      calls.push(['search', query]);
      return listed;
    },
    get: async (pluginId) => {
      calls.push(['get', pluginId]);
      return { plugin: { ...listed.plugins[0], capabilities: [], configFields: [] }, catalog: listed.catalog };
    },
    install: async (request) => {
      calls.push(['install', request]);
      return { pluginId: 'official.video', pluginInstanceId: 'pi_video' };
    },
    update: async (pluginId, request) => {
      calls.push(['update', pluginId, request]);
      return { pluginId, pluginInstanceId: 'pi_video' };
    },
    repair: async (pluginId, request) => {
      calls.push(['repair', pluginId, request]);
      return { pluginId, pluginInstanceId: 'pi_video' };
    },
    setEnabled: async (pluginId, request) => {
      calls.push(['set-enabled', pluginId, request]);
      return { pluginId, pluginInstanceId: 'pi_video' };
    },
    configure: async (pluginId, request) => {
      calls.push(['configure-contribution', pluginId, request]);
      return { pluginId, pluginInstanceId: 'pi_video' };
    },
    uninstall: async (pluginId, request) => {
      calls.push(['uninstall', pluginId, request]);
      return { pluginId, pluginInstanceId: 'pi_video' };
    },
    ...overrides,
  };
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    const raw = request.headers['x-test-session-user'];
    if (typeof raw === 'string' && raw.trim()) request.sessionUserId = raw.trim();
  });
  const routeOptions = {
    manager,
    ...(asset ? { asset } : {}),
    ...(documentation ? { documentation } : {}),
    ...(contributions ? { contributions } : {}),
    ...(bindings ? { bindings } : {}),
    ...(addressedTargets ? { addressedTargets } : {}),
    ...(installedMigration ? { installedMigration } : {}),
    ...(callbackRegistry ? { callbackRegistry } : {}),
    auditLog: {
      append: async (event) => {
        audits.push(event);
        return auditAppend?.(event);
      },
    },
  };
  registerPluginManagerRoutes(app, routeOptions);
  if (upload) await app.register(pluginManagerUploadRoutes, routeOptions);
  await app.ready();
  return { app, audits, calls };
}

test('owner catalog install/update and enable run the dormant migration before the replacement can start', async () => {
  const events = [];
  const digest = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
  const detail = {
    ...listed.plugins[0],
    pluginId: 'official.chatgpt-dot',
    pluginInstanceId: 'pi_dot',
    packageDigest: digest,
    artifact: 'installed',
    lifecycleRevision: 4,
  };
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: detail, catalog: listed.catalog }),
      install: async () => {
        events.push('install');
        return { pluginId: detail.pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
      update: async () => {
        events.push('update');
        return { pluginId: detail.pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
      setEnabled: async () => {
        events.push('enable');
        return { pluginId: detail.pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
    },
    installedMigration: {
      applies: (pluginId) => pluginId === detail.pluginId,
      needsMigration: async (pluginId) => pluginId === detail.pluginId,
      ensure: async (input) => {
        events.push(`migrate:${input.pluginInstanceId}`);
        assert.equal(input.ownerUserId, ownerUserId);
        input.assertCurrent();
      },
    },
  });
  try {
    const install = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: {
        source: { kind: 'catalog', catalogId: 'chatgpt-dot' },
        expectedVersion: '0.2.0-alpha.0',
        expectedDigest: digest,
      },
    });
    assert.equal(install.statusCode, 201, install.payload);

    const update = await app.inject({
      method: 'POST',
      url: `/api/plugin-manager/plugins/${detail.pluginId}/update`,
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedVersion: '0.2.0-alpha.0', expectedRevision: 4 },
    });
    assert.equal(update.statusCode, 200, update.payload);

    const enabled = await app.inject({
      method: 'POST',
      url: `/api/plugin-manager/plugins/${detail.pluginId}/set-enabled`,
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: true, expectedRevision: 4 },
    });
    assert.equal(enabled.statusCode, 200, enabled.payload);
    assert.deepEqual(events, ['install', 'migrate:pi_dot', 'update', 'migrate:pi_dot', 'migrate:pi_dot', 'enable']);
  } finally {
    await app.close();
  }
});

test('migration failures fail closed before enable, while a terminal migration decision leaves enable usable', async () => {
  const digest = `sha512-${Buffer.alloc(64, 6).toString('base64')}`;
  const detail = {
    ...listed.plugins[0],
    pluginId: 'official.chatgpt-dot',
    pluginInstanceId: 'pi_dot',
    packageDigest: digest,
    artifact: 'installed',
    lifecycleRevision: 4,
  };
  const errors = ['dot_migration_conflict', 'dot_legacy_image_dispatch_mismatch', 'dot_migration_request_expired'];
  let migrationError = errors.shift();
  let enableCalls = 0;
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: detail, catalog: listed.catalog }),
      setEnabled: async () => {
        enableCalls += 1;
        return { pluginId: detail.pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
    },
    installedMigration: {
      applies: (pluginId) => pluginId === detail.pluginId,
      needsMigration: async () => true,
      ensure: async () => {
        if (migrationError) throw new Error(migrationError);
      },
    },
  });
  try {
    const enable = () =>
      app.inject({
        method: 'POST',
        url: `/api/plugin-manager/plugins/${detail.pluginId}/set-enabled`,
        headers: writeHeaders,
        remoteAddress: '127.0.0.1',
        payload: { enabled: true, expectedRevision: 4 },
      });
    for (const expected of [
      'dot_migration_conflict',
      'dot_legacy_image_dispatch_mismatch',
      'dot_migration_request_expired',
    ]) {
      const rejected = await enable();
      assert.equal(rejected.statusCode, 409, rejected.payload);
      assert.equal(rejected.json().code, expected);
      assert.equal(enableCalls, 0);
      migrationError = errors.shift();
    }
    const recovered = await enable();
    assert.equal(recovered.statusCode, 200, recovered.payload);
    assert.equal(enableCalls, 1);
  } finally {
    await app.close();
  }
});

test('post-enable shared-connection reconciliation preserves its bounded error contract', async () => {
  const digest = `sha512-${Buffer.alloc(64, 5).toString('base64')}`;
  const detail = {
    ...listed.plugins[0],
    pluginId: 'official.chatgpt-dot',
    pluginInstanceId: 'pi_dot',
    packageDigest: digest,
    artifact: 'installed',
    lifecycleRevision: 4,
  };
  let enableCalls = 0;
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: detail, catalog: listed.catalog }),
      setEnabled: async () => {
        enableCalls += 1;
        return { pluginId: detail.pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
    },
    installedMigration: {
      applies: (pluginId) => pluginId === detail.pluginId,
      needsMigration: async () => true,
      ensure: async () => {},
      afterEnable: async () => {
        throw new PluginSharedExtensionError(409, 'shared_surface_changed');
      },
    },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/api/plugin-manager/plugins/${detail.pluginId}/set-enabled`,
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: true, expectedRevision: 4 },
    });
    assert.equal(response.statusCode, 409, response.payload);
    assert.deepEqual(response.json(), {
      error:
        'shared_surface_changed: The legacy shared connection cannot authorize changed tools. ' +
        'Restore the previously approved plugin version and enable it again, or generate a Server URL ' +
        'in Dot settings, add that connection in ChatGPT and send its subscription message.',
      code: 'shared_surface_changed',
    });
    assert.equal(enableCalls, 1);
  } finally {
    await app.close();
  }
});

test('legacy Dot update disables an enabled instance before replacement and migrates the dormant successor', async () => {
  const events = [];
  const digest = `sha512-${Buffer.alloc(64, 8).toString('base64')}`;
  let detail = {
    ...listed.plugins[0],
    pluginId: 'official.chatgpt-dot',
    pluginInstanceId: 'pi_dot',
    packageDigest: digest,
    artifact: 'installed',
    intent: 'enabled',
    live: 'running',
    lifecycleRevision: 3,
  };
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: detail, catalog: listed.catalog }),
      setEnabled: async (pluginId, request) => {
        events.push(['disable', pluginId, request]);
        assert.deepEqual(request, { enabled: false, expectedRevision: 3 });
        detail = { ...detail, intent: 'disabled', live: 'stopped', lifecycleRevision: 4 };
        return { pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
      update: async (pluginId, request) => {
        events.push(['update', pluginId, request]);
        assert.deepEqual(request, { expectedVersion: '0.2.0-alpha.0', expectedRevision: 4 });
        detail = { ...detail, packageDigest: `${digest}-replacement`, lifecycleRevision: 5 };
        return { pluginId, pluginInstanceId: detail.pluginInstanceId };
      },
    },
    installedMigration: {
      applies: (pluginId) => pluginId === detail.pluginId,
      needsMigration: async (pluginId) => pluginId === detail.pluginId,
      ensure: async (input) => {
        events.push(['migrate', input.pluginId, input.packageDigest]);
        assert.equal(input.pluginInstanceId, detail.pluginInstanceId);
        assert.equal(input.ownerUserId, ownerUserId);
        input.assertCurrent();
      },
    },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/api/plugin-manager/plugins/${detail.pluginId}/update`,
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedVersion: '0.2.0-alpha.0', expectedRevision: 3 },
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(events, [
      ['disable', detail.pluginId, { enabled: false, expectedRevision: 3 }],
      ['update', detail.pluginId, { expectedVersion: '0.2.0-alpha.0', expectedRevision: 4 }],
      ['migrate', detail.pluginId, `${digest}-replacement`],
    ]);
  } finally {
    await app.close();
  }
});

test('detail and crafted disconnect preserve Host-reserved binding while ordinary disconnect works', async () => {
  const store = new MemoryConnectorThreadBindingStore();
  const reserved = store.bind('official.video', '__plugin_system_thread__', 'system-thread', ownerUserId);
  store.bind('official.video', 'room', 'external-thread', ownerUserId);
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: { ...listed.plugins[0], artifact: 'installed' }, catalog: listed.catalog }),
    },
    bindings: new PluginManagerBindings(store, { get: async (id) => ({ createdBy: ownerUserId, title: id }) }),
  });
  try {
    const detail = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video',
      headers: readHeaders,
    });
    assert.equal(detail.statusCode, 200);
    const rows = detail.json().plugin.bindings;
    assert.deepEqual(
      rows.map((row) => row.key),
      ['room'],
    );
    const url = '/api/plugin-manager/plugins/official.video/bindings/disconnect';
    const rejected = await app.inject({
      method: 'POST',
      url,
      headers: writeHeaders,
      payload: {
        key: reserved.externalChatId,
        threadId: reserved.threadId,
        createdAt: reserved.createdAt,
        confirmed: true,
      },
    });
    assert.equal(rejected.statusCode, 409);
    assert.deepEqual(store.getByExternal('official.video', reserved.externalChatId), reserved);
    const removed = await app.inject({
      method: 'POST',
      url,
      headers: writeHeaders,
      payload: { key: rows[0].key, threadId: rows[0].threadId, createdAt: rows[0].createdAt, confirmed: true },
    });
    assert.equal(removed.statusCode, 200);
    assert.equal(store.getByExternal('official.video', 'room'), null);
    assert.deepEqual(store.getByExternal('official.video', reserved.externalChatId), reserved);
  } finally {
    await app.close();
  }
});

test('binding projection is owner-scoped and disconnect rejects missing confirmation and stale bindings', async () => {
  const received = [];
  const shown = { key: 'room/1', threadId: 'thread-1', createdAt: 42 };
  const { app } = await harness({
    overrides: {
      get: async () => ({ plugin: { ...listed.plugins[0], artifact: 'installed' }, catalog: listed.catalog }),
    },
    bindings: {
      list: async (...args) => {
        received.push(args);
        return [{ ...shown, threadTitle: 'My thread' }];
      },
      disconnect: async (...args) => {
        received.push(args);
        return false;
      },
    },
  });
  try {
    const detail = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video',
      headers: readHeaders,
    });
    assert.equal(detail.json().plugin.bindings[0].threadTitle, 'My thread');
    assert.deepEqual(received, [['official.video', ownerUserId]]);
    const url = '/api/plugin-manager/plugins/official.video/bindings/disconnect';
    assert.equal((await app.inject({ method: 'POST', url, headers: writeHeaders, payload: shown })).statusCode, 400);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { host: writeHeaders.host, origin: writeHeaders.origin },
          payload: { ...shown, confirmed: true },
        })
      ).statusCode,
      401,
    );
    const stale = await app.inject({
      method: 'POST',
      url,
      headers: writeHeaders,
      payload: { ...shown, confirmed: true },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, 'STALE_BINDING');
    assert.deepEqual(received[1], ['official.video', ownerUserId, { ...shown, confirmed: true }]);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: writeHeaders,
          payload: { ...shown, confirmed: true, userId: 'victim' },
        })
      ).statusCode,
      400,
    );
  } finally {
    await app.close();
  }
});

test('serves package icons as authenticated same-origin resources with active-content confinement', async () => {
  const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1H0z"/></svg>');
  const { app, calls } = await harness({
    asset: {
      readIcon: async (pluginId) => {
        assert.equal(pluginId, 'official.video');
        return { bytes, contentType: 'image/svg+xml', etag: '"asset-etag"' };
      },
    },
  });
  try {
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/plugin-manager/plugins/official.video/icon' })).statusCode,
      401,
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video/icon',
      headers: readHeaders,
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.headers['content-type'], 'image/svg+xml');
    assert.equal(response.headers.etag, '"asset-etag"');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.match(response.headers['content-security-policy'], /sandbox/);
    assert.deepEqual(response.rawPayload, bytes);
    assert.deepEqual(calls, [], 'asset reads do not add a seventh Manager operation');
  } finally {
    await app.close();
  }
});

test('serves package README only to the direct owner Console without adding an Agent Manager operation', async () => {
  const reads = [];
  const { app, calls } = await harness({
    callbackRegistry: verifiedCallbackRegistry(),
    documentation: {
      readReadme: async (pluginId) => {
        reads.push(pluginId);
        return '# Video Analysis\n\nHuman-facing details.';
      },
    },
  });
  try {
    const path = '/api/plugin-manager/plugins/official.video/documentation';
    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: path,
          headers: {
            host: 'localhost:3004',
            origin: 'http://localhost:3004',
            'x-invocation-id': 'inv-plugin',
            'x-callback-token': 'callback-secret',
          },
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
      401,
    );
    const response = await app.inject({
      method: 'GET',
      url: path,
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(response.json(), { readmeMarkdown: '# Video Analysis\n\nHuman-facing details.' });
    assert.deepEqual(reads, ['official.video']);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

function multipartFile(bytes, { fieldName = 'file', filename = 'plugin.tgz' } = {}) {
  const boundary = '----cat-cafe-f202-plugin-upload';
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
          'Content-Type: application/gzip\r\n\r\n',
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

const archiveReplacement = {
  pluginId: 'official.video',
  pluginInstanceId: 'pi_video',
  currentPackageDigest: `sha512-${'A'.repeat(86)}==`,
  candidatePackageDigest: `sha512-${'B'.repeat(85)}A==`,
  expectedLifecycleRevision: 8,
};

for (const fields of [
  [['replacement', '{bad json']],
  [['replacement', JSON.stringify({ ...archiveReplacement, unexpected: true })]],
  [
    ['replacement', JSON.stringify(archiveReplacement)],
    ['replacement', JSON.stringify(archiveReplacement)],
  ],
  [['unknown', JSON.stringify(archiveReplacement)]],
  [['replacement', ' '.repeat(3000)]],
]) {
  test(`upload rejects invalid replacement fields without audit or admission: ${JSON.stringify(fields).slice(0, 95)}`, async () => {
    const { app, audits, calls } = await harness({ upload: true });
    const boundary = '----replacement-validation';
    const payload = Buffer.from(
      fields
        .map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
        .join('') +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="plugin.tgz"\r\nContent-Type: application/gzip\r\n\r\nbytes\r\n--${boundary}--\r\n`,
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/plugin-manager/plugins/install/upload',
        remoteAddress: '127.0.0.1',
        headers: { ...writeHeaders, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });
      assert.equal(response.statusCode, 400, response.payload);
      assert.deepEqual(audits, []);
      assert.deepEqual(calls, []);
    } finally {
      await app.close();
    }
  });
}

for (const source of [
  { kind: 'local-directory', path: '/tmp/plugin' },
  { kind: 'git', url: 'https://example.test/plugin.git' },
]) {
  test(`JSON install rejects archive confirmation for ${source.kind}`, async () => {
    const { app, calls, audits } = await harness();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/plugin-manager/plugins/install',
        headers: writeHeaders,
        remoteAddress: '127.0.0.1',
        payload: { source, replacement: archiveReplacement },
      });
      assert.equal(response.statusCode, 400);
      assert.deepEqual(calls, []);
      assert.deepEqual(audits, []);
    } finally {
      await app.close();
    }
  });
}

function verifiedCallbackRegistry({ policy } = {}) {
  const verify = async (invocationId, callbackToken) =>
    invocationId === 'inv-plugin' && callbackToken === 'callback-secret'
      ? {
          ok: true,
          record: {
            invocationId,
            callbackToken,
            threadId: 'thread-plugin',
            userId: ownerUserId,
            catId: 'codex-sol',
            clientMessageIds: new Set(),
            createdAt: Date.now(),
            expiresAt: null,
            state: 'active',
            ...(policy === undefined ? {} : { toolExecutionPolicy: policy }),
          },
        }
      : { ok: false, reason: 'invalid_token' };
  return { verify, verifyLatest: verify };
}

test('exposes canonical Manager state/lifecycle operations and version update through one service', async () => {
  const { app, audits, calls } = await harness();
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/plugin-manager/plugins' })).statusCode, 401);

    const list = await app.inject({ method: 'GET', url: '/api/plugin-manager/plugins', headers: readHeaders });
    assert.equal(list.statusCode, 200, list.payload);
    assert.equal(list.json().catalog.status, 'degraded');

    const local = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/_local',
      headers: readHeaders,
    });
    assert.equal(local.statusCode, 200, local.payload);
    assert.equal(local.json().catalog.status, 'loading');

    const localDetail = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/_local/official.video',
      headers: readHeaders,
    });
    assert.equal(localDetail.statusCode, 200, localDetail.payload);
    assert.equal(localDetail.json().catalog.status, 'loading');

    const pluginNamedLocal = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/local',
      headers: readHeaders,
    });
    assert.equal(pluginNamedLocal.statusCode, 200, pluginNamedLocal.payload);
    assert.ok(calls.some((call) => call[0] === 'get' && call[1] === 'local'));

    const search = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/search?q=scene',
      headers: readHeaders,
    });
    assert.equal(search.statusCode, 200, search.payload);

    const detail = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video',
      headers: readHeaders,
    });
    assert.equal(detail.statusCode, 200, detail.payload);

    const install = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: {
        source: { kind: 'catalog', catalogId: 'video' },
        expectedVersion: '1.0.0',
        expectedDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
      },
    });
    assert.equal(install.statusCode, 201, install.payload);

    const enabled = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/set-enabled',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: true, expectedRevision: 3 },
    });
    assert.equal(enabled.statusCode, 200, enabled.payload);

    const uninstall = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/uninstall',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedRevision: 4 },
    });
    assert.equal(uninstall.statusCode, 200, uninstall.payload);

    assert.deepEqual(calls, [
      ['list'],
      ['list-local'],
      ['get-local', 'official.video'],
      ['get', 'local'],
      ['search', 'scene'],
      ['get', 'official.video'],
      [
        'install',
        {
          source: { kind: 'catalog', catalogId: 'video' },
          expectedVersion: '1.0.0',
          expectedDigest: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
        },
      ],
      ['set-enabled', 'official.video', { enabled: true, expectedRevision: 3 }],
      ['uninstall', 'official.video', { expectedRevision: 4 }],
    ]);
    assert.deepEqual(
      audits.map((event) => event.data.operation),
      ['install', 'set-enabled', 'uninstall'],
    );

    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/plugin-manager/plugins/official.video/update' })).statusCode,
      403,
    );
    const update = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/update',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedVersion: '1.1.0', expectedRevision: 3 },
    });
    assert.equal(update.statusCode, 200, update.payload);
    assert.deepEqual(calls.at(-1), ['update', 'official.video', { expectedVersion: '1.1.0', expectedRevision: 3 }]);
    assert.equal(audits.at(-1).data.operation, 'update');
    const invalidUpdate = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/update',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedVersion: '1.1.0', expectedRevision: 3, source: { kind: 'git', url: 'https://other.invalid' } },
    });
    assert.equal(invalidUpdate.statusCode, 400);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/plugin-manager/plugins/official.video/repair' })).statusCode,
      403,
    );
  } finally {
    await app.close();
  }
});

test('configuration is a revision-fenced typed contribution, not a seventh Agent management operation', async () => {
  const { app, audits, calls } = await harness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/contributions/configuration',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: {
        expectedRevision: 3,
        updates: [
          { key: 'provider', value: 'gemini' },
          { key: 'apiKey', value: 'secret-value' },
        ],
      },
    });

    assert.equal(response.statusCode, 200, response.payload);
    assert.deepEqual(calls, [
      [
        'configure-contribution',
        'official.video',
        {
          expectedRevision: 3,
          updates: [
            { key: 'provider', value: 'gemini' },
            { key: 'apiKey', value: 'secret-value' },
          ],
        },
      ],
    ]);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].data.target, 'plugin-configuration-contribution');
    assert.deepEqual(audits[0].data.keys, ['provider', 'apiKey']);
    assert.equal(JSON.stringify(audits).includes('secret-value'), false);
  } finally {
    await app.close();
  }
});

test('write routes require direct loopback owner access before audit or service calls', async () => {
  const { app, audits, calls } = await harness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/set-enabled',
      headers: writeHeaders,
      remoteAddress: '203.0.113.7',
      payload: { enabled: true, expectedRevision: 1 },
    });
    assert.equal(response.statusCode, 403, response.payload);
    assert.deepEqual(audits, []);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('verified Agent principal can read and mutate through the same owner/loopback gates', async () => {
  const { app, audits, calls } = await harness({ callbackRegistry: verifiedCallbackRegistry() });
  const callbackHeaders = {
    host: 'localhost:3004',
    origin: 'http://localhost:3004',
    'x-invocation-id': 'inv-plugin',
    'x-callback-token': 'callback-secret',
  };
  try {
    const list = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins',
      headers: callbackHeaders,
      remoteAddress: '127.0.0.1',
    });
    assert.equal(list.statusCode, 200, list.payload);

    const enabled = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/set-enabled',
      headers: callbackHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: true, expectedRevision: 3 },
    });
    assert.equal(enabled.statusCode, 200, enabled.payload);
    assert.deepEqual(calls, [['list'], ['set-enabled', 'official.video', { enabled: true, expectedRevision: 3 }]]);
    assert.equal(audits[0].data.operator, 'cat:codex-sol');
  } finally {
    await app.close();
  }
});

test('verified Agent principal discovers and invokes only active plugin-declared direct tools', async () => {
  const contributionCalls = [];
  const inputSchema = {
    type: 'object',
    properties: { videoUrl: { type: 'string' } },
    required: ['videoUrl'],
  };
  const { app, audits } = await harness({
    callbackRegistry: verifiedCallbackRegistry(),
    contributions: {
      listPluginTools: async (pluginId) => {
        contributionCalls.push(['list-tools', pluginId]);
        return [
          {
            contributionId: 'video-analysis-toolset',
            name: 'video_analysis',
            description: 'Analyze a remote video.',
            inputSchema,
          },
        ];
      },
      callPluginTool: async (pluginId, contributionId, toolName, args) => {
        contributionCalls.push(['call', pluginId, contributionId, toolName, args]);
        return { content: [{ type: 'text', text: 'analyzed' }] };
      },
    },
  });
  const callbackHeaders = {
    host: 'localhost:3004',
    origin: 'http://localhost:3004',
    'x-invocation-id': 'inv-plugin',
    'x-callback-token': 'callback-secret',
  };
  try {
    const listedTools = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/official.video/contributions/tools',
      headers: callbackHeaders,
      remoteAddress: '127.0.0.1',
    });
    assert.equal(listedTools.statusCode, 200, listedTools.payload);
    assert.deepEqual(listedTools.json(), {
      pluginId: 'official.video',
      tools: [
        {
          contributionId: 'video-analysis-toolset',
          name: 'video_analysis',
          description: 'Analyze a remote video.',
          inputSchema,
        },
      ],
    });

    const invoked = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/contributions/call',
      headers: callbackHeaders,
      remoteAddress: '127.0.0.1',
      payload: {
        contributionId: 'video-analysis-toolset',
        toolName: 'video_analysis',
        arguments: { videoUrl: 'https://media.example/video.mp4' },
      },
    });
    assert.equal(invoked.statusCode, 200, invoked.payload);
    assert.deepEqual(invoked.json(), { content: [{ type: 'text', text: 'analyzed' }] });
    assert.deepEqual(contributionCalls, [
      ['list-tools', 'official.video'],
      [
        'call',
        'official.video',
        'video-analysis-toolset',
        'video_analysis',
        { videoUrl: 'https://media.example/video.mp4' },
      ],
    ]);
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0].data, {
      target: 'plugin-contribution',
      stage: 'requested',
      operator: 'cat:codex-sol',
      pluginId: 'official.video',
      contributionId: 'video-analysis-toolset',
      toolName: 'video_analysis',
    });
  } finally {
    await app.close();
  }
});

test('every restricted Agent policy is denied before Manager mutations and contribution calls', async () => {
  for (const policy of [
    { mode: 'read_only', replayDeniedToolNames: [] },
    { mode: 'callback_allowlist', allowedCallbackRoutes: [] },
  ]) {
    const readOnlyHarness = await harness({ callbackRegistry: verifiedCallbackRegistry({ policy }) });
    try {
      const read = await readOnlyHarness.app.inject({
        method: 'GET',
        url: '/api/plugin-manager/plugins',
        headers: {
          host: 'localhost:3004',
          origin: 'http://localhost:3004',
          'x-invocation-id': 'inv-plugin',
          'x-callback-token': 'callback-secret',
        },
        remoteAddress: '127.0.0.1',
      });
      assert.equal(read.statusCode, policy.mode === 'read_only' ? 200 : 403, read.payload);
      if (policy.mode === 'callback_allowlist') {
        assert.equal(read.json().reason, 'callback_allowlist_tool_policy');
      }

      const denied = await readOnlyHarness.app.inject({
        method: 'POST',
        url: '/api/plugin-manager/plugins/official.video/uninstall',
        headers: {
          host: 'localhost:3004',
          origin: 'http://localhost:3004',
          'x-invocation-id': 'inv-plugin',
          'x-callback-token': 'callback-secret',
        },
        remoteAddress: '127.0.0.1',
        payload: { expectedRevision: 3 },
      });
      assert.equal(denied.statusCode, 403, `${policy.mode}: ${denied.payload}`);
      const contributionDenied = await readOnlyHarness.app.inject({
        method: 'POST',
        url: '/api/plugin-manager/plugins/official.video/contributions/call',
        headers: {
          host: 'localhost:3004',
          origin: 'http://localhost:3004',
          'x-invocation-id': 'inv-plugin',
          'x-callback-token': 'callback-secret',
        },
        remoteAddress: '127.0.0.1',
        payload: {
          contributionId: 'video-analysis-toolset',
          toolName: 'video_analysis',
          arguments: {},
        },
      });
      assert.equal(contributionDenied.statusCode, 403, `${policy.mode}: ${contributionDenied.payload}`);
      assert.deepEqual(readOnlyHarness.audits, []);
      assert.deepEqual(readOnlyHarness.calls, policy.mode === 'read_only' ? [['list']] : []);
    } finally {
      await readOnlyHarness.app.close();
    }
  }
});

test('invalid Agent authority cannot reach a Manager mutation', async () => {
  const invalidHarness = await harness({ callbackRegistry: verifiedCallbackRegistry() });
  try {
    const denied = await invalidHarness.app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/uninstall',
      headers: {
        host: 'localhost:3004',
        origin: 'http://localhost:3004',
        'x-invocation-id': 'inv-plugin',
        'x-callback-token': 'wrong-secret',
      },
      remoteAddress: '127.0.0.1',
      payload: { expectedRevision: 3 },
    });
    assert.equal(denied.statusCode, 401, denied.payload);
    assert.deepEqual(invalidHarness.audits, []);
    assert.deepEqual(invalidHarness.calls, []);
  } finally {
    await invalidHarness.app.close();
  }
});

test('multipart upload is a bounded transport adapter for local-archive install and cleans its temp path', async () => {
  let admittedPath;
  let existedDuringAdmission = false;
  const { app, audits, calls } = await harness({
    upload: true,
    overrides: {
      install: async (request) => {
        const { access } = await import('node:fs/promises');
        admittedPath = request.source.path;
        await access(admittedPath);
        existedDuringAdmission = true;
        calls.push(['install', request]);
        return { pluginId: 'local.uploaded', pluginInstanceId: 'pi_uploaded' };
      },
    },
  });
  const body = multipartFile(Buffer.from('archive bytes'));
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install/upload',
      headers: { ...writeHeaders, 'content-type': body.contentType },
      remoteAddress: '127.0.0.1',
      payload: body.payload,
    });
    assert.equal(response.statusCode, 201, response.payload);
    assert.equal(existedDuringAdmission, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].source.kind, 'local-archive');
    assert.equal(audits[0].data.sourceKind, 'local-archive');
    assert.equal(JSON.stringify(audits).includes(admittedPath), false);
    const { access } = await import('node:fs/promises');
    await assert.rejects(access(admittedPath), { code: 'ENOENT' });
  } finally {
    await app.close();
  }
});

test('multipart upload rejects missing/wrong file parts before audit or Manager admission', async () => {
  const { app, audits, calls } = await harness({ upload: true });
  const body = multipartFile(Buffer.from('archive bytes'), { fieldName: 'not-file' });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install/upload',
      headers: { ...writeHeaders, 'content-type': body.contentType },
      remoteAddress: '127.0.0.1',
      payload: body.payload,
    });
    assert.equal(response.statusCode, 400, response.payload);
    assert.deepEqual(audits, []);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('closed request validation rejects ambiguous or extra mutation fields', async () => {
  const { app, audits, calls } = await harness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/set-enabled',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: true, expectedRevision: 1, repair: true },
    });
    assert.equal(response.statusCode, 400, response.payload);
    assert.equal(response.json().code, 'INVALID_REQUEST');
    assert.deepEqual(audits, []);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('an unknown read origin is not an installation request source or an admission bypass', async () => {
  const { app, audits, calls } = await harness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { source: { kind: 'unknown', packageName: null, trust: 'unknown' } },
    });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().code, 'INVALID_REQUEST');
    assert.deepEqual(audits, []);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('audit admission is fail-closed and happens before each mutation', async () => {
  let serviceCalls = 0;
  const { app, calls } = await harness({
    overrides: {
      uninstall: async () => {
        serviceCalls += 1;
        throw new Error('must not run');
      },
    },
    auditAppend: async () => {
      throw new Error('disk unavailable');
    },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/uninstall',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { expectedRevision: 1 },
    });
    assert.equal(response.statusCode, 503, response.payload);
    assert.equal(response.json().code, 'AUDIT_UNAVAILABLE');
    assert.equal(serviceCalls, 0);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('maps stale revision and catalog fences to conflict without retrying', async () => {
  let calls = 0;
  const { app } = await harness({
    overrides: {
      setEnabled: async () => {
        calls += 1;
        throw new PluginManagerServiceError('STALE_REVISION', 'stale');
      },
    },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/official.video/set-enabled',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { enabled: false, expectedRevision: 3 },
    });
    assert.equal(response.statusCode, 409, response.payload);
    assert.deepEqual(response.json(), { error: 'stale', code: 'STALE_REVISION' });
    assert.equal(calls, 1);
  } finally {
    await app.close();
  }
});

test('local path install audit records source kind but never persists the raw path', async () => {
  const { app, audits } = await harness();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { source: { kind: 'local-archive', path: '/private/tmp/secret-name.tgz' } },
    });
    assert.equal(response.statusCode, 201, response.payload);
    assert.equal(audits[0].data.sourceKind, 'local-archive');
    assert.equal(JSON.stringify(audits[0]).includes('/private/tmp/secret-name.tgz'), false);
  } finally {
    await app.close();
  }
});

test('git install passes the closed source through one Manager route without auditing the repository URL', async () => {
  const { app, audits, calls } = await harness();
  const url = 'https://git.example.invalid/plugins/example.git';
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { source: { kind: 'git', url } },
    });
    assert.equal(response.statusCode, 201, response.payload);
    assert.deepEqual(calls, [['install', { source: { kind: 'git', url } }]]);
    assert.equal(audits[0].data.sourceKind, 'git');
    assert.equal(JSON.stringify(audits[0]).includes(url), false);

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/plugin-manager/plugins/install',
      headers: writeHeaders,
      remoteAddress: '127.0.0.1',
      payload: { source: { kind: 'git', url, extra: true } },
    });
    assert.equal(invalid.statusCode, 400, invalid.payload);
  } finally {
    await app.close();
  }
});

test('home local read routes retain authentication, query validation and private namespace', async () => {
  const { app, calls } = await harness({
    overrides: {
      searchLocal: async (query) => {
        calls.push(['search-local', query]);
        return { ...listed, catalog: { status: 'loading', refreshedAt: null } };
      },
    },
  });
  try {
    for (const url of [
      '/api/plugin-manager/plugins/_local',
      '/api/plugin-manager/plugins/_local/search?q=video',
      '/api/plugin-manager/plugins/_local/official.video',
    ]) {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
    }
    assert.deepEqual(calls, []);
    const search = await app.inject({
      method: 'GET',
      url: '/api/plugin-manager/plugins/_local/search?q=video',
      headers: readHeaders,
    });
    assert.equal(search.statusCode, 200, search.payload);
    assert.equal(search.json().catalog.status, 'loading');
    assert.deepEqual(calls, [['search-local', 'video']]);
    for (const url of [
      '/api/plugin-manager/plugins/_local/search?q=video&extra=true',
      '/api/plugin-manager/plugins/_local/-invalid',
    ]) {
      assert.equal((await app.inject({ method: 'GET', url, headers: readHeaders })).statusCode, 400);
    }
    assert.deepEqual(calls, [['search-local', 'video']]);
  } finally {
    await app.close();
  }
});

test('home local detail scopes bindings to the verified session or callback user', async () => {
  const owners = [];
  const { app } = await harness({
    callbackRegistry: verifiedCallbackRegistry(),
    overrides: {
      getLocal: async () => ({
        plugin: { ...listed.plugins[0], artifact: 'installed' },
        catalog: listed.catalog,
      }),
    },
    bindings: {
      list: async (id, owner) => {
        owners.push([id, owner]);
        return [];
      },
    },
  });
  const url = '/api/plugin-manager/plugins/_local/official.video';
  const callbackHeaders = {
    host: 'localhost:3004',
    origin: 'http://localhost:3004',
    'x-invocation-id': 'inv-plugin',
    'x-callback-token': 'callback-secret',
  };
  try {
    const session = await app.inject({ method: 'GET', url, headers: { 'x-test-session-user': 'reader-user' } });
    assert.equal(session.statusCode, 200, session.payload);
    const callback = await app.inject({ method: 'GET', url, headers: callbackHeaders, remoteAddress: '127.0.0.1' });
    assert.equal(callback.statusCode, 200, callback.payload);
    assert.deepEqual(owners, [
      ['official.video', 'reader-user'],
      ['official.video', ownerUserId],
    ]);
    const rejected = await app.inject({
      method: 'GET',
      url,
      remoteAddress: '127.0.0.1',
      headers: { ...callbackHeaders, 'x-callback-token': 'wrong-secret' },
    });
    assert.equal(rejected.statusCode, 401);
    assert.equal(owners.length, 2);
  } finally {
    await app.close();
  }
});

test('repair retains the Manager owner, strict revision and audit boundaries', async () => {
  const { app, calls, audits } = await harness();
  try {
    const path = '/api/plugin-manager/plugins/official.video/repair';
    const denied = await app.inject({ method: 'POST', url: path, payload: { expectedRevision: 3 } });
    assert.equal(denied.statusCode, 403);
    const extra = await app.inject({
      method: 'POST',
      url: path,
      headers: writeHeaders,
      payload: { expectedRevision: 3, force: true },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(extra.statusCode, 400);
    assert.equal(calls.length, 0);
    const ok = await app.inject({
      method: 'POST',
      url: path,
      headers: writeHeaders,
      payload: { expectedRevision: 3 },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(ok.statusCode, 200, ok.payload);
    assert.deepEqual(calls, [['repair', 'official.video', { expectedRevision: 3 }]]);
    assert.equal(audits.at(-1).data.operation, 'repair');
  } finally {
    await app.close();
  }
});

test('address discovery and editing use existing owner auth, hide action methods and retain exact revision', async () => {
  const calls = [];
  const { app } = await harness({
    addressedTargets: {
      list: async () => [
        {
          kind: 'plugin',
          id: 'pi_dot',
          pluginId: 'official.dot',
          alias: 'dot',
          lifecycleRevision: 7,
          addressRevision: 2,
          displayName: 'Dot',
        },
      ],
      known: async () => [],
      configure: async (...args) => {
        calls.push(args);
        if (args[1].expectedRevision !== 2) throw new Error('Stale address revision');
      },
    },
  });
  try {
    const url = '/api/plugin-manager/instances/pi_dot/address';
    const payload = { alias: 'assistant', icon: 'blocks', expectedRevision: 2 };
    assert.equal((await app.inject({ method: 'PATCH', url, payload })).statusCode, 403);
    const discovery = await app.inject({ url: '/api/plugin-manager/addressed-targets', headers: readHeaders });
    assert.equal(discovery.statusCode, 200);
    assert.equal(discovery.json().targets[0].id, 'pi_dot');
    assert.equal('method' in discovery.json().targets[0], false);
    assert.equal((await app.inject({ method: 'PATCH', url, headers: writeHeaders, payload })).statusCode, 200);
    assert.deepEqual(calls[0], ['pi_dot', payload]);
    assert.equal(
      (await app.inject({ method: 'PATCH', url, headers: writeHeaders, payload: { ...payload, expectedRevision: 1 } }))
        .statusCode,
      409,
    );
    assert.equal(
      (await app.inject({ method: 'PATCH', url, headers: writeHeaders, payload: { ...payload, method: 'arbitrary' } }))
        .statusCode,
      400,
    );
  } finally {
    await app.close();
  }
});

for (const type of ['svg', 'png']) {
  test(`address avatar distinguishes owner selection from a ${type} package fallback`, async () => {
    const packageIcon = { type, src: '/api/plugin-manager/plugins/official.dot/icon' };
    const target = {
      kind: 'plugin',
      id: 'pi_dot',
      pluginId: 'official.dot',
      alias: 'dot',
      displayName: 'Dot',
      lifecycleRevision: 7,
      addressRevision: 1,
      installed: true,
      enabled: true,
    };
    const { app } = await harness({
      overrides: {
        list: async () => ({
          ...listed,
          plugins: [{ ...listed.plugins[0], pluginId: target.pluginId, icon: packageIcon }],
        }),
      },
      addressedTargets: { list: async () => (target.installed ? [target] : []), known: async () => [target] },
    });
    const discover = async () => {
      const response = await app.inject({ url: '/api/plugin-manager/addressed-targets', headers: readHeaders });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    try {
      const before = await discover();
      for (const view of [before.targets[0], before.knownTargets[0]]) {
        assert.deepEqual(view.icon, packageIcon);
        assert.equal(view.addressIcon, undefined);
      }
      target.icon = '/uploads/chosen-dot.png';
      target.addressRevision = 2;
      const selected = await discover();
      for (const view of [selected.targets[0], selected.knownTargets[0]]) {
        assert.equal(view.addressIcon, target.icon);
        assert.deepEqual(view.icon, { type: 'png', src: target.icon });
      }
      // Clearing the selection and later retiring never promotes the package image to an owner choice.
      delete target.icon;
      target.addressRevision = 3;
      target.installed = false;
      target.enabled = false;
      const restored = await discover();
      assert.deepEqual(restored.targets, []);
      assert.deepEqual(restored.knownTargets[0].icon, packageIcon);
      assert.equal(restored.knownTargets[0].addressIcon, undefined);
    } finally {
      await app.close();
    }
  });
}
