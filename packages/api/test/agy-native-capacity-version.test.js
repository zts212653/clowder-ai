import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyOAuthFile } from '../dist/config/agy-account.js';
import { resolveAgyCapacityScope } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-capacity-store.js';
import { resolveCliCommand } from '../dist/utils/cli-resolve.js';

test('version and capacity evidence are scoped to the canonical executable, account grant, profile and model', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-capacity-version-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profileHome = join(root, 'profile');
  const credentialHome = join(root, 'account');
  const credential = agyOAuthFile(credentialHome);
  mkdirSync(join(profileHome, '.gemini/config'), { recursive: true });
  mkdirSync(join(credential, '..'), { recursive: true });
  const command = resolveCliCommand('git');
  assert.ok(command, 'Git is required to run the repository tests');
  const input = { command, profileHome, credentialHome, model: 'gemini-4-carbon-high' };
  assert.equal(await resolveAgyCapacityScope(input), undefined);
  const writeGrant = (access, refresh) =>
    writeFileSync(
      credential,
      JSON.stringify({ auth_method: 'consumer', token: { access_token: access, refresh_token: refresh } }),
      { mode: 0o600 },
    );
  writeGrant('synthetic-access-one', 'synthetic-grant-one');
  const initial = await resolveAgyCapacityScope(input);
  assert.match(initial?.cliVersion ?? '', /^\d+\.\d+\.\d+$/);
  assert.match(initial.scopeId, /^[a-f0-9]{64}$/);
  writeGrant('synthetic-access-two', 'synthetic-grant-one');
  assert.equal((await resolveAgyCapacityScope(input))?.scopeId, initial.scopeId);
  writeGrant('synthetic-access-three', 'synthetic-grant-two');
  assert.notEqual((await resolveAgyCapacityScope(input))?.scopeId, initial.scopeId);
  assert.notEqual(
    (await resolveAgyCapacityScope({ ...input, model: 'gemini-4-carbon-low' }))?.scopeId,
    initial.scopeId,
  );
  assert.equal(await resolveAgyCapacityScope({ ...input, command: join(root, 'missing') }), undefined);
  await assert.rejects(resolveAgyCapacityScope({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
});
