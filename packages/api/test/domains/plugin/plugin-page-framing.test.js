import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import Fastify from 'fastify';

import { securityHeadersPlugin } from '../../../dist/infrastructure/security-headers.js';
import { pluginWebhookForwardingRoutes } from '../../../dist/routes/plugin/plugin-webhook-forwarding-routes.js';

const apps = [];
const PLUGIN_ID = 'dev.page-framing';
const PAGE_PATH = 'credential/paas-fixture';

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function pageResponse(kind, status = 200) {
  if (kind === 'html') {
    return {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<!doctype html><p>credential</p>',
    };
  }
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true }) };
}

async function appFor({ kind = 'html', status = 200 } = {}) {
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('sessionUserId', undefined);
  app.addHook('onRequest', async (request) => {
    const owner = request.headers['x-cat-cafe-user'];
    if (typeof owner === 'string') request.sessionUserId = owner;
  });
  await app.register(securityHeadersPlugin);
  await app.register(pluginWebhookForwardingRoutes, {
    webhooks: {
      resolvePluginWebhook: (pluginId, path) =>
        pluginId === PLUGIN_ID && path === PAGE_PATH
          ? { contributionId: 'credential', path: PAGE_PATH, methods: ['GET'], anonymous: false }
          : undefined,
      callPluginWebhook: async () => pageResponse(kind, status),
    },
  });
  return app;
}

const frameRequest = {
  headers: {
    'x-cat-cafe-user': 'owner',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-dest': 'iframe',
  },
};

test('an authenticated same-origin iframe may frame a plugin HTML page', async () => {
  const app = await appFor();
  const response = await app.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: frameRequest.headers,
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/html/);
  assert.equal(response.headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.doesNotMatch(response.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(response.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
});

test('a top-level navigation keeps the Host anti-clickjacking policy', async () => {
  const app = await appFor();
  const response = await app.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: { ...frameRequest.headers, 'sec-fetch-dest': 'document' },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
});

test('an unauthenticated, cross-site, non-GET or non-HTML read is never relaxed', async () => {
  const app = await appFor();
  const anonymous = await app.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'iframe' },
  });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.headers['x-frame-options'], 'DENY');

  const foreign = [
    { ...frameRequest.headers, 'sec-fetch-site': 'cross-site' },
    { ...frameRequest.headers, 'sec-fetch-site': 'same-site' },
    { ...frameRequest.headers, 'sec-fetch-site': 'none' },
  ];
  for (const headers of foreign) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
      headers,
    });
    assert.equal(response.statusCode, 200, JSON.stringify(headers));
    assert.equal(response.headers['x-frame-options'], 'DENY');
  }

  const json = await appFor({ kind: 'json' });
  const jsonResponse = await json.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: frameRequest.headers,
  });
  assert.equal(jsonResponse.statusCode, 200);
  assert.equal(jsonResponse.headers['x-frame-options'], 'DENY');

  const failed = await appFor({ status: 500 });
  const failedResponse = await failed.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: frameRequest.headers,
  });
  assert.equal(failedResponse.statusCode, 500);
  assert.equal(failedResponse.headers['x-frame-options'], 'DENY');

  const write = await app.inject({
    method: 'POST',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: frameRequest.headers,
  });
  assert.equal(write.statusCode, 405);
  assert.equal(write.headers['x-frame-options'], 'DENY');
});

test('the relaxed page keeps the package sandbox policy and only changes framing', async () => {
  const app = await appFor();
  const response = await app.inject({
    method: 'GET',
    url: `/api/plugins/${PLUGIN_ID}/${PAGE_PATH}?threadId=thread-1`,
    headers: frameRequest.headers,
  });
  const directives = response.headers['content-security-policy']
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean);
  assert.deepEqual(directives, ['sandbox allow-scripts', "frame-ancestors 'self'"]);
});
