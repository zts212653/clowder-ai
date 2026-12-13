/**
 * Qoder member-parity create defaults (2026-12-12).
 *
 * Astra 6.3's review found that POST /api/cats for a Qoder member without an
 * explicit `mcpSupport` returned 201 while the catalog stored
 * `mcpSupport: false, mcpSupportExplicit: true` — i.e. the omitted field was
 * recorded as a deliberate human opt-out and the member lost every family tool.
 * The cat-template variant says `mcpSupport: true`, so creation must agree while
 * still preserving a genuinely explicit `false`.
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { _resetCachedConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { readRuntimeCatCatalog } from '../dist/config/runtime-cat-catalog.js';
import { catsRoutes } from '../dist/routes/cats.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';

function qoderPayload(catId, overrides = {}) {
  return {
    catId,
    name: `Qoder probe ${catId}`,
    displayName: `Qoder probe ${catId}`,
    color: { primary: '#123456', secondary: '#abcdef' },
    mentionPatterns: [`@${catId}`],
    roleDescription: '成员默认值回归',
    clientId: 'qoder',
    defaultModel: 'Qwen4-Max',
    accountRef: 'qoder',
    ...overrides,
  };
}

test('POST /api/cats defaults Qoder family MCP to enabled and keeps an explicit off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-create-defaults-'));
  const template = JSON.parse(readFileSync(new URL('../../../cat-template.json', import.meta.url), 'utf8'));
  mkdirSync(join(root, '.cat-cafe'));
  writeFileSync(join(root, 'cat-template.json'), JSON.stringify(template));
  writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(template));
  const saved = ['CAT_TEMPLATE_PATH', 'CAT_CAFE_GLOBAL_CONFIG_ROOT', 'CAT_CAFE_CONFIG_ROOT'].map((key) => [
    key,
    process.env[key],
  ]);
  const restore = isolateAccountAuthEnvironment();
  process.env.CAT_TEMPLATE_PATH = join(root, 'cat-template.json');
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  // Pin the route's project root through the declared config root. Do not
  // chdir: the test runner's relative `--import` args are inherited by worker
  // child processes, and a temporary cwd makes them unresolvable.
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  const app = Fastify();
  await app.register(catsRoutes);
  try {
    const headers = { 'x-cat-cafe-user': 'owner-a' };
    const omitted = await app.inject({
      method: 'POST',
      url: '/api/cats',
      headers,
      payload: qoderPayload('qoder-default-probe'),
    });
    assert.equal(omitted.statusCode, 201, omitted.body);

    const off = await app.inject({
      method: 'POST',
      url: '/api/cats',
      headers,
      payload: qoderPayload('qoder-off-probe', { mcpSupport: false }),
    });
    assert.equal(off.statusCode, 201, off.body);

    const getMember = async (id) => {
      const read = await app.inject({ method: 'GET', url: '/api/cats', headers });
      assert.equal(read.statusCode, 200, read.body);
      return read.json().cats.find((item) => item.id === id);
    };
    const created = await getMember('qoder-default-probe');
    assert.equal(created.mcpSupport, true);
    assert.equal(created.mcpSupportExplicit, undefined);
    const configs = toAllCatConfigs(readRuntimeCatCatalog(root));
    assert.equal(configs['qoder-default-probe'].mcpSupport, true, 'an omitted field follows the Qoder template');
    assert.equal(configs['qoder-default-probe'].mcpSupportExplicit, undefined, 'a default is not a choice');
    assert.equal(configs['qoder-off-probe'].mcpSupport, false, 'an explicit false survives creation');
    assert.equal(configs['qoder-off-probe'].mcpSupportExplicit, true);

    // The documented opt-out for an already-enabled member: PATCH the switch
    // off without first turning it on. This is the operation the activation doc
    // tells the operator to use, so verify it end to end rather than only the
    // web payload.
    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/cats/qoder-default-probe',
      headers,
      payload: { mcpSupport: false },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    const afterPatch = toAllCatConfigs(readRuntimeCatCatalog(root))['qoder-default-probe'];
    assert.equal(afterPatch.mcpSupport, false, 'the direct PATCH records the opt-out');
    assert.equal(afterPatch.mcpSupportExplicit, true, 'and marks it as an explicit human choice');

    // Both members now start off. Only a genuinely omitted switch gets the ACP default.
    for (const [id, decision, expected] of [
      ['qoder-off-probe', { mcpSupport: false }, false],
      ['qoder-default-probe', {}, true],
    ]) {
      const switched = await app.inject({
        method: 'PATCH',
        url: `/api/cats/${id}`,
        headers,
        payload: {
          clientId: 'acp',
          carrier: 'acp',
          configurationSource: 'native_tool',
          accountRef: null,
          defaultModel: '',
          acp: { command: 'zcode', startupArgs: [] },
          ...decision,
        },
      });
      assert.equal(switched.statusCode, 200, switched.body);
      const member = await getMember(id);
      assert.equal(member.clientId, 'acp');
      assert.equal(member.mcpSupport, expected);
      assert.equal(member.mcpSupportExplicit, decision.mcpSupport === undefined ? undefined : true);
    }

    // Re-sending the whitelist during a pool edit implies on, but the value
    // did not change. Neither add nor remove a confirmation in that case.
    for (const confirmed of [true, false]) {
      const id = confirmed ? 'acp-confirmed' : 'acp-default';
      const acp = { command: 'zcode', startupArgs: [], mcpWhitelist: ['cat-cafe-collab'] };
      const createdAcp = await app.inject({
        method: 'POST',
        url: '/api/cats',
        headers,
        payload: qoderPayload(id, {
          configurationSource: 'native_tool',
          clientId: 'acp',
          carrier: 'acp',
          accountRef: undefined,
          defaultModel: '',
          ...(confirmed ? { mcpSupport: true } : {}),
          acp,
        }),
      });
      assert.equal(createdAcp.statusCode, 201, createdAcp.body);
      const before = await getMember(id);
      assert.equal(before.mcpSupportExplicit, confirmed ? true : undefined);
      const edited = await app.inject({
        method: 'PATCH',
        url: `/api/cats/${id}`,
        headers,
        payload: { acp: { ...acp, pool: { maxLiveProcesses: 2 } } },
      });
      assert.equal(edited.statusCode, 200, edited.body);
      const after = await getMember(id);
      assert.equal(after.acp.pool.maxLiveProcesses, 2);
      assert.equal(after.mcpSupport, true);
      assert.equal(after.mcpSupportExplicit, before.mcpSupportExplicit);
    }

    // A value supplied by the editor to preserve the displayed state is
    // distinct from a direct API choice, even when it changes the old value.
    const whitelist = { command: 'zcode', startupArgs: [], mcpWhitelist: ['cat-cafe-collab'] };
    for (const [payload, value, explicit] of [
      [{ mcpSupport: false, mcpSupportExplicit: false }, false, undefined],
      [
        { acp: { ...whitelist, pool: { maxLiveProcesses: 3 } }, mcpSupport: false, mcpSupportExplicit: false },
        false,
        undefined,
      ],
      [{ mcpSupport: false }, false, true],
      [{ mcpSupport: false, mcpSupportExplicit: false }, false, true],
      [{ mcpSupport: true, mcpSupportExplicit: false }, true, undefined],
      [{ mcpSupport: true }, true, true],
    ]) {
      const edited = await app.inject({ method: 'PATCH', url: '/api/cats/acp-default', headers, payload });
      assert.equal(edited.statusCode, 200, edited.body);
      const after = await getMember('acp-default');
      assert.equal(after.mcpSupport, value);
      assert.equal(after.mcpSupportExplicit, explicit, JSON.stringify(payload));
    }

    // Client-only switch: the member editor removes the unchanged ACP object.
    for (const explicit of [true, false]) {
      const id = explicit ? 'acp-keep-off' : 'acp-implicit';
      const createdAcp = await app.inject({
        method: 'POST',
        url: '/api/cats',
        headers,
        payload: qoderPayload(id, {
          configurationSource: 'native_tool',
          clientId: 'opencode',
          carrier: 'acp',
          accountRef: undefined,
          defaultModel: '',
          mcpSupport: false,
          acp: { command: 'zcode', startupArgs: ['acp'] },
        }),
      });
      assert.equal(createdAcp.statusCode, 201, createdAcp.body);
      const before = await getMember(id);
      const switched = await app.inject({
        method: 'PATCH',
        url: `/api/cats/${id}`,
        headers,
        payload: {
          agentProvider: null,
          clientId: 'acp',
          expectedRevision: before.configurationRevision,
          ...(explicit ? { mcpSupport: false } : {}),
        },
      });
      assert.equal(switched.statusCode, 200, switched.body);
      const after = await getMember(id);
      assert.equal(after.clientId, 'acp');
      assert.equal(after.mcpSupport, !explicit);
      assert.equal(after.mcpSupportExplicit, explicit ? true : undefined);
    }
  } finally {
    await app.close();
    restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    _resetCachedConfig();
  }
});
