import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../src/config/codex-account-launch.js';
import { writeCredential } from '../src/config/credentials.js';
import { installAmbientCodexAccount } from './helpers/f320-auth-environment.js';

test('private execution home depends on the real selected account, gateway and canonical workspace', async (t) => {
  installAmbientCodexAccount(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f320-api-consumer-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, 'workspace');
  const otherCwd = join(root, 'other-workspace');
  await mkdir(cwd);
  await mkdir(otherCwd);
  const baseUrl = 'http://127.0.0.1:1/v1';
  const previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
  });
  for (const id of ['selected-a', 'selected-b']) {
    writeCatalogAccount(root, id, { clientId: 'openai', authType: 'api_key', baseUrl });
    writeCredential(id, { apiKey: id + '-fixture-key' }, root);
  }
  const descriptor = (id: string, workingDirectory = cwd) => {
    const profile = resolveByAccountRef(root, id);
    assert.ok(profile);
    return resolveCodexAccountLaunch(profile, { cwd: workingDirectory, env: { HOME: root } });
  };
  const original = descriptor('selected-b');
  const executionHome = resolveCodexApiExecutionHome(original, baseUrl, cwd, {});
  assert.equal(existsSync(executionHome), false, 'planning must not create new account state');
  assert.notEqual(executionHome, original.credentialHome);
  assert.notEqual(executionHome, resolveCodexApiExecutionHome(descriptor('selected-a'), baseUrl, cwd, {}));
  assert.notEqual(executionHome, resolveCodexApiExecutionHome(original, 'http://127.0.0.1:2/v1', cwd, {}));
  assert.notEqual(
    executionHome,
    resolveCodexApiExecutionHome(descriptor('selected-b', otherCwd), baseUrl, otherCwd, {}),
  );
  writeCredential('selected-b', { apiKey: 'new-fixture-key' }, root);
  assert.equal(executionHome, resolveCodexApiExecutionHome(descriptor('selected-b'), baseUrl, cwd, {}));
});
