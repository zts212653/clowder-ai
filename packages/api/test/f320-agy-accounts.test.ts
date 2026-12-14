import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import Fastify from 'fastify';
import { resolveForClient } from '../src/config/account-resolver.js';
import { readAccountStoreSnapshot } from '../src/config/account-store-snapshot.js';
import { areWin32DirectoriesAclPrivate } from '../src/config/win32-fs-security.js';
import { accountsRoutes } from '../src/routes/accounts.js';

let root: string;
let saved: NodeJS.ProcessEnv;
const headers = { 'x-cat-cafe-user': 'fixture' };
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-')));
  saved = { ...process.env };
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
});
afterEach(() => {
  process.env = saved;
  rmSync(root, { recursive: true, force: true });
});

test('AGY accounts own independent official login directories; saving never binds a member or copies tokens', async () => {
  const runtime = join(root, 'runtime');
  const scripts = join(runtime, 'packages', 'api', 'dist', 'scripts');
  const bin = join(root, 'bin');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(scripts, 'agy-account-login.js'), '');
  writeFileSync(join(bin, process.platform === 'win32' ? 'agy.cmd' : 'agy'), '', { mode: 0o700 });
  process.env.CAT_CAFE_RUNTIME_ROOT = runtime;
  process.env.PATH = bin + delimiter + process.env.PATH;
  const app = Fastify();
  await app.register(accountsRoutes);
  try {
    const create = (name: string) =>
      app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers,
        payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: name, agyOAuth: true },
      });
    const a = await create('work');
    const b = await create('personal');
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    const av = a.json().profile;
    const bv = b.json().profile;
    assert.equal(av.agy?.storage, 'cli_file');
    assert.notEqual(av.agy.credentialHome, bv.agy.credentialHome);
    assert.equal(av.agyLoginStatus, 'not_logged_in');
    assert.ok(av.agyLoginCommand?.includes('agy-account-login.js'));
    if (process.platform === 'win32')
      assert.ok(areWin32DirectoriesAclPrivate([av.agy.credentialHome, bv.agy.credentialHome]));
    else assert.equal(lstatSync(av.agy.credentialHome).mode & 0o077, 0);
    assert.deepEqual(readAccountStoreSnapshot(root).resolve(av.id).account?.agy, av.agy);
    assert.deepEqual(resolveForClient(root, 'google', av.id)?.agy, av.agy);
    assert.equal(resolveForClient(root, 'google', av.id)?.envVars, undefined);
    assert.equal(a.json().selection, undefined);
    const file = join(av.agy.credentialHome, '.gemini/antigravity-cli/antigravity-oauth-token');
    writeFileSync(
      file,
      JSON.stringify({
        token: { access_token: 'F320-FAKE-ACCESS', refresh_token: 'F320-FAKE-REFRESH', expiry: '2000-01-01T00:00:00Z' },
        auth_method: 'consumer',
      }),
      { mode: 0o600 },
    );
    const listed = await app.inject({ url: `/api/accounts?projectPath=${encodeURIComponent(root)}`, headers });
    const account = listed.json().providers.find((p: { id: string }) => p.id === av.id);
    assert.equal(account.agyLoginStatus, 'refreshable', 'expiry with a refresh token is not a logged-out account');
    assert.ok(!listed.body.includes('F320-FAKE-ACCESS'));
    assert.ok(!listed.body.includes('F320-FAKE-REFRESH'));
    assert.ok(!readFileSync(join(root, '.cat-cafe/accounts.json'), 'utf8').includes('F320-FAKE'));
    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/accounts/${av.id}`,
      headers,
      payload: { projectPath: root, displayName: 'renamed' },
    });
    assert.equal(rename.statusCode, 200, rename.body);
    assert.deepEqual(rename.json().profile.agy, av.agy);
  } finally {
    await app.close();
  }
});

test('AGY account creation rejects alternate credentials and caller-owned login paths', async () => {
  const app = Fastify();
  await app.register(accountsRoutes);
  try {
    for (const delta of [
      { apiKey: 'fake' },
      { baseUrl: 'https://example.test' },
      { envVars: { HOME: root } },
      { authType: 'api_key' },
      { googleCloudProjectId: 'sample-project' },
      { agy: { credentialHome: root } },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/accounts',
        headers,
        payload: {
          projectPath: root,
          authType: 'oauth',
          clientId: 'google',
          displayName: 'bad',
          agyOAuth: true,
          ...delta,
        },
      });
      assert.equal(response.statusCode, 400, JSON.stringify(delta));
    }
  } finally {
    await app.close();
  }
});

test('explicit AGY binding uses F320 preview/commit and leaves inactive and ACP members on their prior account', async () => {
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  process.env.CAT_CAFE_RUNTIME_ROOT = root;
  process.env.CAT_CAFE_WORKSPACE_ROOT = root;
  const cats = ['first', 'second', 'sleepy', 'acp'];
  const catalog = {
    version: 2,
    reviewPolicy: {
      requireDifferentFamily: false,
      preferActiveInThread: false,
      preferLead: false,
      excludeUnavailable: true,
    },
    breeds: [
      {
        id: 'siamese',
        catId: 'first',
        name: 'siamese',
        displayName: 'siamese',
        avatar: '/avatars/gemini.png',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: ['@first'],
        roleDescription: 'fixture',
        defaultVariantId: 'first',
        variants: cats.map((id) => ({
          id,
          catId: id,
          clientId: 'google',
          defaultModel: 'gemini-4-argon-high',
          accountRef: 'gemini',
          mcpSupport: true,
          cli: { command: 'agy', outputFormat: 'stream-json' },
          ...(id === 'acp' ? { carrier: 'acp', acp: { command: 'agy', startupArgs: ['acp'] } } : {}),
          agyProfile: {
            enabled: true,
            carrier: id === 'acp' ? 'acp' : 'native',
            profileId: id,
            model: 'gemini-4-argon-high',
            autoApprove: true,
            trustedWorkspaces: [],
          },
        })),
      },
    ],
    roster: Object.fromEntries(
      cats.map((id) => [
        id,
        { family: 'siamese', roles: ['assistant'], lead: false, available: id !== 'sleepy', evaluation: 'fixture' },
      ]),
    ),
  };
  mkdirSync(join(root, '.cat-cafe'), { recursive: true });
  const catalogPath = join(root, '.cat-cafe/cat-catalog.json');
  writeFileSync(catalogPath, JSON.stringify(catalog));
  writeFileSync(join(root, 'cat-template.json'), JSON.stringify(catalog));
  const app = Fastify();
  await app.register(accountsRoutes);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: 'work', agyOAuth: true },
    });
    assert.equal(created.statusCode, 200, created.body);
    const account = created.json().profile;
    const url = `/api/accounts/${account.id}/agy/binding/`;
    const preview = () =>
      app.inject({ method: 'POST', url: url + 'preview', headers, payload: { projectPath: root, scope: 'local' } });
    assert.equal((await preview()).statusCode, 409, 'unprepared accounts cannot become active');
    writeFileSync(
      join(account.agy.credentialHome, '.gemini/antigravity-cli/antigravity-oauth-token'),
      JSON.stringify({
        token: { access_token: 'fake', refresh_token: 'fake-refresh', expiry: '2099-01-01T00:00:00Z' },
        auth_method: 'consumer',
      }),
      { mode: 0o600 },
    );
    const planned = await preview();
    assert.equal(planned.statusCode, 200, planned.body);
    assert.deepEqual(
      planned.json().targets.map((target: { catId: string }) => target.catId),
      ['first', 'second'],
    );
    const committed = await app.inject({
      method: 'POST',
      url: url + 'commit',
      headers,
      payload: { projectPath: root, scope: 'local', previewToken: planned.json().previewToken },
    });
    assert.equal(committed.statusCode, 200, committed.body);
    const after = JSON.parse(readFileSync(catalogPath, 'utf8'));
    assert.deepEqual(
      after.breeds[0].variants.map((member: { accountRef: string }) => member.accountRef),
      [account.id, account.id, 'gemini', 'gemini'],
    );
    assert.deepEqual(
      after.breeds[0].variants.map((member: { agyProfile: unknown }) => member.agyProfile),
      catalog.breeds[0].variants.map((member) => member.agyProfile),
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: url + 'commit',
          headers,
          payload: { projectPath: root, scope: 'local', previewToken: planned.json().previewToken },
        })
      ).statusCode,
      409,
      'stale previews cannot silently overwrite a newer binding',
    );
  } finally {
    await app.close();
  }
});
