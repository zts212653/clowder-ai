// Reviewer-authored guards (Sonnet, PR #7293 @ 3d4e9c90ad). Each test pins one claim the PR makes about
// ?view=preferences that no existing test kills a mutant for.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONCIERGE_CONFIG_DEFAULTS, createCatId } from '@cat-cafe/shared';
import { createWebPreferencesFixture } from './helpers/f317-web-preferences-fixture.js';

const PREFS = '/api/concierge/config?view=preferences';

async function login(f: Awaited<ReturnType<typeof createWebPreferencesFixture>>) {
  const res = await f.app.inject({ url: '/api/session' });
  assert.equal(res.statusCode, 200);
  assert.ok(res.headers['set-cookie']);
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  assert.ok(cookie);
  return { cookie, origin: 'http://localhost:5102' };
}

// G1 — "沿既有 resolveStrictUserId": callers with no session and no explicit header get 401 on GET and PUT,
// including the shapes where resolveUserId(default-user) would instead answer as 'default-user'.
const ANONYMOUS: Record<string, Record<string, string>> = {
  'no origin, no header, no cookie (bare local caller)': {},
  'trusted frontend origin http://localhost:3003, no session': { origin: 'http://localhost:3003' },
  'loopback origin http://127.0.0.1:3003, no session': { origin: 'http://127.0.0.1:3003' },
};
for (const [name, headers] of Object.entries(ANONYMOUS)) {
  test(`G1 preferences GET and PUT refuse: ${name}`, async (t) => {
    const f = await createWebPreferencesFixture();
    t.after(() => f.close());
    const read = await f.app.inject({ url: PREFS, headers });
    const write = await f.app.inject({ method: 'PUT', url: PREFS, headers, payload: { ballSize: 77 } });
    assert.equal(read.statusCode, 401, 'GET');
    assert.equal(write.statusCode, 401, 'PUT');
    assert.notEqual((await f.config.getSaved(f.ownerId)).ballSize, 77);
  });
}

// G2 — "thread preferredCats 仍用 get()": a preferences-view PUT that carries only an unrelated field, while the
// saved member is gone, must route the existing concierge thread to the effective member, never the dead id.
test('G2 preferences PUT syncs thread preferredCats from the effective member, not the saved dead id', async (t) => {
  const f = await createWebPreferencesFixture();
  t.after(() => f.close());
  const { cookie, origin } = await login(f);
  const headers = { cookie, origin };
  const threadId = await f.threads.getOrCreate(f.ownerId);
  await f.threadStore.updatePreferredCats(threadId, [createCatId('stale-before-save')]);
  assert.equal((await f.config.getSaved(f.ownerId)).dutyCatProfileId, 'sonnet');

  const res = await f.app.inject({ method: 'PUT', url: PREFS, headers, payload: { ballSize: 96 } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().config.dutyCatProfileId, 'sonnet', 'form-facing config stays the saved member');
  assert.deepEqual((await f.threadStore.get(threadId))?.preferredCats, [f.member.id]);
});

// G3 — "失败恢复": the write lands, `get()` still answers, but the explicit saved-record readback fails. The route
// must say so (503, phase readback) instead of answering 200 with the effective record as `config`, which would
// let the form show the substitute as if it were the user's saved choice and persist it on the next save.
// `get()` is pinned independent of getSaved so the failure reaches the route's own getSaved call, not get().
test('G3 preferences PUT reports an unconfirmed result when the saved readback fails after the write', async (t) => {
  const f = await createWebPreferencesFixture();
  t.after(() => f.close());
  const { cookie, origin } = await login(f);
  const headers = { cookie, origin };
  const realGetSaved = f.config.getSaved.bind(f.config);
  let wrote = false;
  const realPatch = f.config.patch.bind(f.config);
  const realPut = f.config.put.bind(f.config);
  f.config.patch = async (...args: Parameters<typeof f.config.patch>) => {
    const out = await realPatch(...args);
    wrote = true;
    return out;
  };
  f.config.put = async (...args: Parameters<typeof f.config.put>) => {
    const out = await realPut(...args);
    wrote = true;
    return out;
  };
  f.config.get = async () => ({ ...CONCIERGE_CONFIG_DEFAULTS, dutyCatProfileId: f.member.id, ballSize: 96 });
  f.config.getSaved = async (userId: string) => {
    if (wrote) throw new Error('saved readback failed after write');
    return realGetSaved(userId);
  };
  const res = await f.app.inject({ method: 'PUT', url: PREFS, headers, payload: { ballSize: 96 } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().phase, 'readback');
  assert.equal(res.json().code, 'configuration_write_unconfirmed');
  assert.equal((await realGetSaved(f.ownerId)).ballSize, 96, 'the write itself did land');
});
