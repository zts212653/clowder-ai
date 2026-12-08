import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AgentRegistry } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { getService } from '../../dist/domains/cats/services/agents/routing/route-helpers.js';
import { configuredAcpMemberForAdmission } from '../helpers/configured-acp-member.js';

let root;
let savedRoot;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acp-registration-availability-'));
  mkdirSync(join(root, '.cat-cafe'));
  savedRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
});
afterEach(() => {
  if (savedRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = savedRoot;
  rmSync(root, { recursive: true, force: true });
});

function config(id, accountRef = id) {
  return {
    id,
    name: id,
    displayName: id,
    color: { primary: '#111111', secondary: '#eeeeee' },
    avatar: '/fixture.png',
    mentionPatterns: [`@${id}`],
    roleDescription: 'fixture',
    clientId: 'kimi',
    accountRef,
    defaultModel: 'kimi-code/k3',
    mcpSupport: false,
  };
}

function construct(t, accountRef, acpConfig = {}) {
  return configuredAcpMemberForAdmission(t, {
    projectRoot: root,
    config: config('kimi', accountRef),
    model: 'kimi-code/k3',
    acpConfig,
  });
}

test('rejected Kimi registration preserves the account diagnostic without creating a service or leaking a key', (t) => {
  const secret = 'FAKE_ORPHAN_KEY_NOT_FOR_OUTPUT';
  writeFileSync(join(root, '.cat-cafe/credentials.json'), JSON.stringify({ kimi: { apiKey: secret } }));
  const registry = new AgentRegistry();
  assert.throws(
    () => construct(t, 'kimi'),
    (error) => {
      registry.markUnavailable('kimi', error.reason);
      return error.reason?.code === 'rejected-account-binding';
    },
  );
  const reasons = registry.getAllUnavailableEntries();
  assert.throws(
    () => getService({}, 'kimi', reasons),
    /kimi.*rejected-account-binding.*torn credential without account metadata/,
  );
  assert.doesNotMatch(JSON.stringify([...reasons]), new RegExp(secret));
  assert.equal(registry.has('kimi'), false);
  assert.equal(registry.getAllEntries().size, 0);
  assert.throws(() => registry.get('kimi'), /torn credential without account metadata/);
});

test('native OAuth registration is healthy while a separate orphan stays unavailable', (t) => {
  writeFileSync(
    join(root, '.cat-cafe/accounts.json'),
    JSON.stringify({ native: { authType: 'oauth', clientId: 'kimi' } }),
  );
  writeFileSync(join(root, '.cat-cafe/credentials.json'), JSON.stringify({ kimi: { apiKey: 'FAKE_ORPHAN' } }));
  const member = construct(t, 'native');
  assert.equal(member.service.implementationSnapshot().clientId, 'kimi');
  assert.equal(member.getMetrics().liveProcessCount, 0);
});

test('missing account binding reports why the configured cat cannot register', (t) => {
  assert.throws(() => construct(t, 'missing-native'), /missing-account-binding/);
});

test('registry diagnostics are immutable snapshots and cannot make a removed member look present', () => {
  const registry = new AgentRegistry();
  const reason = { code: 'rejected-account-binding', message: 'account rejected' };
  registry.markUnavailable('kimi', reason);
  const snapshot = registry.getAllUnavailableEntries();
  reason.message = 'changed after registration';
  assert.equal(snapshot.get('kimi').message, 'account rejected');
  assert.equal(Object.isFrozen(snapshot.get('kimi')), true);
  const service = { async *invoke() {} };
  registry.register('kimi', service);
  assert.equal(registry.get('kimi'), service);
  assert.equal(registry.getAllUnavailableEntries().size, 0);
  assert.equal(snapshot.size, 1, 'an in-flight router retains its own generation');
  registry.markUnavailable('kimi', reason);
  assert.equal(registry.has('kimi'), false);
  registry.reset();
  assert.equal(registry.getAllUnavailableEntries().size, 0);
  assert.equal(registry.getAllEntries().size, 0);
});

test('a known cat without a registration is unavailable; an unknown identifier stays unknown', () => {
  assert.throws(() => getService({}, 'opus'), /AgentService unavailable.*not-registered/);
  assert.throws(() => getService({}, 'no-such-fixture-cat'), /^Error: Unknown cat ID: no-such-fixture-cat$/);
  assert.throws(() => getService({}, 'toString'), /^Error: Unknown cat ID: toString$/);
});

test('saved experimental httpstream is refused before launch', (t) => {
  assert.throws(() => construct(t, 'kimi', { transport: 'httpstream', experimental: true }), /ACP_TRANSPORT_RETIRED/);
});
