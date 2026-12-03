import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { linkSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { accountsRoutes } from '../dist/routes/accounts.js';

test(
  'Windows account listing keeps AGY login and quota ACL queries off the API event loop',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-account-list-acl-')));
    const saved = { ...process.env };
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
    const app = Fastify();
    t.after(async () => {
      await app.close();
      process.env = saved;
      rmSync(root, { recursive: true, force: true });
    });
    const headers = { 'x-cat-cafe-user': 'fixture' };
    await app.register(accountsRoutes);
    const created = await app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers,
      payload: { projectPath: root, authType: 'oauth', clientId: 'google', displayName: 'ACL fixture', agyOAuth: true },
    });
    assert.equal(created.statusCode, 200, created.body);
    const profile = created.json().profile;
    const file = join(profile.agy.credentialHome, '.gemini/antigravity-cli/antigravity-oauth-token');
    const fixtureToken = 'synthetic-agy-acl-token';
    writeFileSync(
      file,
      JSON.stringify({
        token: { access_token: fixtureToken, expiry: '2099-01-01T00:00:00Z' },
        auth_method: 'consumer',
      }),
      { mode: 0o600 },
    );
    const original = childProcess.spawnSync;
    let mainThreadAclChecks = 0;
    const probe = t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], ...options: unknown[]) => {
      const encoded = Array.isArray(args) ? args[args.indexOf('-EncodedCommand') + 1] : undefined;
      if (
        encoded &&
        Buffer.from(encoded, 'base64').toString('utf16le').includes('[System.IO.Directory]::GetAccessControl')
      ) {
        mainThreadAclChecks++;
      }
      return Reflect.apply(original, childProcess, [command, args, ...options]);
    });
    syncBuiltinESMExports();
    try {
      const response = await app.inject({ url: `/api/accounts?projectPath=${encodeURIComponent(root)}`, headers });
      assert.equal(response.statusCode, 200, response.body);
      const account = response.json().providers.find((entry: { id: string }) => entry.id === profile.id);
      assert.equal(account.agyLoginStatus, 'ready');
      assert.equal(account.agyQuotaReady, true);
      assert.ok(!response.body.includes(fixtureToken));
      // An alias outside the controlled profile view must disable both projections.
      linkSync(file, join(root, 'uncontrolled-alias'));
      const unsafe = await app.inject({ url: `/api/accounts?projectPath=${encodeURIComponent(root)}`, headers });
      assert.equal(unsafe.statusCode, 200, unsafe.body);
      const unsafeAccount = unsafe.json().providers.find((entry: { id: string }) => entry.id === profile.id);
      assert.equal(unsafeAccount.agyLoginStatus, 'unreadable');
      assert.equal(unsafeAccount.agyQuotaReady, false);
      assert.ok(!unsafe.body.includes(fixtureToken));

      assert.equal(mainThreadAclChecks, 0);
    } finally {
      probe.mock.restore();
      syncBuiltinESMExports();
    }
  },
);
