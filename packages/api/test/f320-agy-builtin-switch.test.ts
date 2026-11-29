import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { CatCafeConfig } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { toAllCatConfigs } from '../src/config/cat-config-loader.js';
import { readLocalAccountSelection } from '../src/config/local-account-selection.js';
import { createRuntimeCat, updateRuntimeCat } from '../src/config/runtime-cat-catalog.js';
import { accountsRoutes } from '../src/routes/accounts.js';

let root: string;
let saved: NodeJS.ProcessEnv;
let platform: PropertyDescriptor | undefined;
const headers = { 'x-cat-cafe-user': 'fixture' };
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-builtin-')));
  saved = { ...process.env };
  for (const key of ['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION']) delete process.env[key];
  for (const key of [
    'CAT_CAFE_GLOBAL_CONFIG_ROOT',
    'CAT_CAFE_CONFIG_ROOT',
    'CAT_CAFE_RUNTIME_ROOT',
    'CAT_CAFE_WORKSPACE_ROOT',
  ])
    process.env[key] = root;
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
  // The builtin login lives in each member's private profile keychain, which only exists on macOS.
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  process.env = saved;
  rmSync(root, { recursive: true, force: true });
});

function catalog(ids: readonly string[], accountRef: string, selected?: string, mode?: 'follow' | 'override') {
  return {
    version: 2,
    ...(selected ? { selectedAccountRefs: { google: selected } } : {}),
    reviewPolicy: {
      requireDifferentFamily: false,
      preferActiveInThread: false,
      preferLead: false,
      excludeUnavailable: true,
    },
    breeds: [
      {
        id: 'siamese',
        catId: ids[0],
        name: 'siamese',
        displayName: 'siamese',
        avatar: '/avatars/gemini.png',
        color: { primary: '#123456', secondary: '#abcdef' },
        mentionPatterns: [`@${ids[0]}`],
        roleDescription: 'fixture',
        defaultVariantId: ids[0],
        variants: ids.map((id) => ({
          id,
          catId: id,
          nickname: id,
          clientId: 'google',
          defaultModel: 'gemini-4-argon-high',
          accountRef,
          ...(mode ? { accountBindingMode: mode } : {}),
          mcpSupport: true,
          cli: { command: 'agy', outputFormat: 'stream-json' },
          agyProfile: {
            enabled: true,
            carrier: 'native',
            profileId: `profile-${id}`,
            homeRoot: join(root, 'profiles'),
            model: 'gemini-4-argon-high',
            autoApprove: true,
            trustedWorkspaces: [],
          },
        })),
      },
    ],
    roster: Object.fromEntries(
      ids.map((id) => [
        id,
        { family: 'siamese', roles: ['assistant'], lead: false, available: true, evaluation: 'fixture' },
      ]),
    ),
  };
}

test('the account page can switch AGY members back to the builtin Gemini login once their profile logins are ready', async () => {
  const cats = ['first', 'second'];
  for (const id of cats) mkdirSync(join(root, 'profiles', `profile-${id}`), { recursive: true });
  const logins = new Map<string, string>();
  const app = Fastify();
  await app.register(accountsRoutes, { agyKeychainIdentityInspector: (home) => logins.get(home) });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: 'side', agyOAuth: true },
    });
    assert.equal(created.statusCode, 200, created.body);
    const side = created.json().profile.id as string;
    mkdirSync(join(root, '.cat-cafe'), { recursive: true });
    const catalogPath = join(root, '.cat-cafe/cat-catalog.json');
    // Members currently follow the side account, as after switching to it on the account page.
    writeFileSync(catalogPath, JSON.stringify(catalog(cats, side, side, 'follow')));
    writeFileSync(join(root, 'cat-template.json'), JSON.stringify(catalog(cats, 'gemini')));
    const call = (action: 'preview' | 'commit', previewToken?: string) =>
      app.inject({
        method: 'POST',
        url: `/api/accounts/gemini/agy/binding/${action}`,
        headers,
        payload: { projectPath: root, scope: 'local', ...(previewToken ? { previewToken } : {}) },
      });

    logins.set(join(root, 'profiles', 'profile-first'), 'main@example.test');
    const unready = await call('preview');
    assert.equal(unready.statusCode, 409, unready.body);
    assert.equal(unready.json().error, 'agy_default_login_not_logged_in: second');

    logins.set(join(root, 'profiles', 'profile-second'), 'side@example.test');
    const conflict = await call('preview');
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().error, 'agy_default_login_identity_conflict: first, second');

    logins.set(join(root, 'profiles', 'profile-second'), 'main@example.test');
    const planned = await call('preview');
    assert.equal(planned.statusCode, 200, planned.body);
    assert.deepEqual(
      planned
        .json()
        .targets.map((target: { catId: string; previousAccountRef: string }) => [
          target.catId,
          target.previousAccountRef,
        ]),
      [
        ['first', side],
        ['second', side],
      ],
    );
    const committed = await call('commit', planned.json().previewToken);
    assert.equal(committed.statusCode, 200, committed.body);
    assert.equal(committed.json().selection.accountRef, 'gemini');
    const after = JSON.parse(readFileSync(catalogPath, 'utf8'));
    assert.deepEqual(after.selectedAccountRefs, { google: 'gemini' });
    assert.deepEqual(
      after.breeds[0].variants.map((member: { accountRef: string }) => member.accountRef),
      ['gemini', 'gemini'],
    );
  } finally {
    await app.close();
  }
});

test('members re-bound one by one keep the confirmed choice; the reader reports where each member really is', () => {
  // 11-26 08:4x: five AGY members PATCHed to the builtin login while the stored choice stayed on the side account.
  const side = 'agy-5d4da615-3c15-4ede-b505-f7664fe6bbe2';
  const selection = readLocalAccountSelection(
    catalog(['first', 'second'], 'gemini', side) as unknown as CatCafeConfig,
    'google',
  );
  assert.equal(selection.state, 'selected');
  assert.equal(selection.accountRef, side, 'writers keep consuming the confirmed choice');
  assert.deepEqual(
    selection.members.map((member) => [member.id, member.accountRef, member.available, member.bindingMode]),
    [
      ['first', 'gemini', true, 'unresolved'],
      ['second', 'gemini', true, 'unresolved'],
    ],
    'the page reads the actual accounts to show that nobody runs on the choice',
  );
});

test('a confirmed choice that every member keeps out of as an override reads back as chosen', async () => {
  const cats = ['first', 'second'];
  const app = Fastify();
  await app.register(accountsRoutes);
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: 'side', agyOAuth: true },
    });
    assert.equal(created.statusCode, 200, created.body);
    const side = created.json().profile;
    writeFileSync(
      join(side.agy.credentialHome, '.gemini/antigravity-cli/antigravity-oauth-token'),
      JSON.stringify({
        token: { access_token: 'fake', refresh_token: 'fake-refresh', expiry: '2099-01-01T00:00:00Z' },
        auth_method: 'consumer',
      }),
      { mode: 0o600 },
    );
    mkdirSync(join(root, '.cat-cafe'), { recursive: true });
    // Both members already keep their own account; the family choice changes with nobody following it.
    writeFileSync(
      join(root, '.cat-cafe/cat-catalog.json'),
      JSON.stringify(catalog(cats, 'gemini', 'gemini', 'override')),
    );
    writeFileSync(join(root, 'cat-template.json'), JSON.stringify(catalog(cats, 'gemini')));
    const url = `/api/accounts/${side.id}/agy/binding/`;
    const planned = await app.inject({
      method: 'POST',
      url: `${url}preview`,
      headers,
      payload: { projectPath: root, scope: 'local' },
    });
    assert.equal(planned.statusCode, 200, planned.body);
    assert.deepEqual(planned.json().targets, []);
    assert.deepEqual(
      planned.json().exceptions.map((member: { catId: string }) => member.catId),
      cats,
    );
    const committed = await app.inject({
      method: 'POST',
      url: `${url}commit`,
      headers,
      payload: { projectPath: root, scope: 'local', previewToken: planned.json().previewToken },
    });
    assert.equal(committed.statusCode, 200, committed.body);
    const members = await app.inject({ method: 'GET', url: '/api/accounts/agy/members', headers });
    assert.equal(members.statusCode, 200, members.body);
    const selection = members.json().selection;
    assert.equal(selection.state, 'selected');
    assert.equal(selection.accountRef, side.id);
    assert.deepEqual(
      selection.members.map((member: { id: string; accountRef: string; bindingMode: string }) => [
        member.id,
        member.accountRef,
        member.bindingMode,
      ]),
      [
        ['first', 'gemini', 'override'],
        ['second', 'gemini', 'override'],
      ],
    );
  } finally {
    await app.close();
  }
});

test('re-enabling the last follower of the confirmed Codex choice still returns to that choice, not to the override in use', () => {
  const codex = (id: string, accountRef: string, mode: 'follow' | 'override') => ({
    id,
    catId: id,
    nickname: id,
    clientId: 'openai',
    defaultModel: 'gpt-6.1-sol',
    accountRef,
    accountBindingMode: mode,
    mcpSupport: true,
    cli: { command: 'codex', outputFormat: 'json' },
  });
  const fixture = {
    ...catalog(['placeholder'], 'gemini'),
    selectedAccountRefs: { openai: 'codex' },
    breeds: [
      {
        ...catalog(['placeholder'], 'gemini').breeds[0],
        catId: 'follower',
        mentionPatterns: ['@follower'],
        defaultVariantId: 'follower',
        variants: [codex('follower', 'codex', 'follow'), codex('pinned', 'codex-b', 'override')],
      },
    ],
    roster: {
      follower: { family: 'maine', roles: ['assistant'], lead: false, available: false, evaluation: 'fixture' },
      pinned: { family: 'maine', roles: ['assistant'], lead: false, available: true, evaluation: 'fixture' },
    },
  };
  assert.equal(readLocalAccountSelection(fixture as unknown as CatCafeConfig, 'openai').accountRef, 'codex');
  // Re-enabling admits the member only with a ready native Codex login.
  process.env.CODEX_HOME = join(root, '.codex');
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const claims = { 'https://api.openai.com/auth': { chatgpt_user_id: 'fixture', chatgpt_account_id: 'fixture' } };
  writeFileSync(
    join(process.env.CODEX_HOME, 'auth.json'),
    JSON.stringify({
      tokens: { id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`, account_id: 'fixture' },
    }),
  );
  mkdirSync(join(root, '.cat-cafe'), { recursive: true });
  writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(fixture));
  writeFileSync(join(root, 'cat-template.json'), JSON.stringify(fixture));
  const after = updateRuntimeCat(root, 'follower', { available: true });
  const follower = toAllCatConfigs(after).follower;
  assert.equal(follower.accountRef, 'codex');
  assert.equal(follower.accountBindingMode, 'follow');
});

// Failure-mode sweep (#7473 review): every ordinary member writer leaves a confirmed choice intact.
for (const [client, builtin, model, command] of [
  ['google', 'gemini', 'gemini-4-argon-high', 'agy'],
  ['anthropic', 'claude', 'claude-sonnet-5-5', 'claude'],
  ['openai', 'codex', 'gpt-6.1-sol', 'codex'],
] as const) {
  for (const action of ['nickname', 'create'] as const) {
    test(`${client}: a confirmed zero-follower choice survives a member ${action}`, () => {
      process.env.CODEX_HOME = join(root, '.codex');
      mkdirSync(process.env.CODEX_HOME, { recursive: true });
      const claims = { 'https://api.openai.com/auth': { chatgpt_user_id: 'fixture', chatgpt_account_id: 'fixture' } };
      writeFileSync(
        join(process.env.CODEX_HOME, 'auth.json'),
        JSON.stringify({
          tokens: {
            id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`,
            account_id: 'fixture',
          },
        }),
      );
      const chosen = `${client}-confirmed-b`;
      const base = catalog(['first'], 'gemini');
      const fixture = {
        ...base,
        selectedAccountRefs: { [client]: chosen },
        breeds: [
          {
            ...base.breeds[0],
            catId: 'first',
            variants: ['first', 'second'].map((id) => ({
              id,
              catId: id,
              nickname: id,
              clientId: client,
              defaultModel: model,
              accountRef: builtin,
              accountBindingMode: 'override',
              mcpSupport: true,
              cli: { command, outputFormat: 'stream-json' },
            })),
          },
        ],
        roster: Object.fromEntries(
          ['first', 'second'].map((id) => [
            id,
            { family: 'siamese', roles: ['assistant'], lead: false, available: true, evaluation: 'fixture' },
          ]),
        ),
      };
      mkdirSync(join(root, '.cat-cafe'), { recursive: true });
      writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(fixture));
      writeFileSync(join(root, 'cat-template.json'), JSON.stringify(fixture));
      const after =
        action === 'nickname'
          ? updateRuntimeCat(root, 'first', { nickname: 'renamed' })
          : createRuntimeCat(root, {
              catId: 'newcomer',
              name: 'Newcomer',
              displayName: 'Newcomer',
              avatar: '/avatars/gemini.png',
              color: { primary: '#123456', secondary: '#abcdef' },
              mentionPatterns: ['@newcomer'],
              roleDescription: 'fixture',
              clientId: client,
              carrier: 'cli',
              defaultModel: model,
              accountRef: builtin,
              mcpSupport: true,
              cli: { command, outputFormat: 'stream-json' },
            } as Parameters<typeof createRuntimeCat>[1]);
      assert.equal(readLocalAccountSelection(after, client).accountRef, chosen);
    });
  }
}

test('the builtin login check also compares members already on the builtin login, not only those switching in', async () => {
  const cats = ['first', 'second', 'third'];
  for (const id of cats) mkdirSync(join(root, 'profiles', `profile-${id}`), { recursive: true });
  const logins = new Map(cats.map((id) => [join(root, 'profiles', `profile-${id}`), 'main@example.test']));
  // 印印's case: one member was bound to the builtin login on its own, and its profile holds another account.
  logins.set(join(root, 'profiles', 'profile-third'), 'other@example.test');
  const app = Fastify();
  await app.register(accountsRoutes, { agyKeychainIdentityInspector: (home) => logins.get(home) });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: 'side', agyOAuth: true },
    });
    const side = created.json().profile.id as string;
    const fixture = catalog(cats, side, side, 'follow');
    Object.assign(fixture.breeds[0].variants[2], { accountRef: 'gemini', accountBindingMode: 'override' });
    mkdirSync(join(root, '.cat-cafe'), { recursive: true });
    writeFileSync(join(root, '.cat-cafe/cat-catalog.json'), JSON.stringify(fixture));
    writeFileSync(join(root, 'cat-template.json'), JSON.stringify(catalog(cats, 'gemini')));
    const preview = () =>
      app.inject({
        method: 'POST',
        url: '/api/accounts/gemini/agy/binding/preview',
        headers,
        payload: { projectPath: root, scope: 'local' },
      });
    const conflict = await preview();
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().error, 'agy_default_login_identity_conflict: first, second, third');
    logins.set(join(root, 'profiles', 'profile-third'), 'main@example.test');
    const planned = await preview();
    assert.equal(planned.statusCode, 200, planned.body);
    assert.deepEqual(
      planned.json().targets.map((target: { catId: string }) => target.catId),
      ['first', 'second'],
    );
  } finally {
    await app.close();
  }
});
